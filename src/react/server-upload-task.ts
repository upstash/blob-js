import { clock } from '../browser/clock.ts';
import { fromRouteStatus, isAbort, resolveHeaders, type HeadersProvider } from '../browser/task.ts';
import { NetworkError, requireXhr, sendXhr, type XhrResponse } from '../browser/xhr.ts';
import { BlobError, PLATFORM_BODY_CAP_HINT, USER_MESSAGE, warnDev } from '../shared/errors.ts';

export type ServerUploadSnapshot<TResponse> = {
  loaded: number;
  total: number;
  percent: number;
  /** Not settled: queued, uploading or finishing. */
  pending: boolean;
} & (
  // The payload a state does not carry is `?: undefined` rather than absent, so `upload.response`
  // and `upload.error` read straight off the union without narrowing on `status` first.
  /** 'finishing': every byte is sent and the route has not answered yet. */
  | { status: 'queued' | 'uploading' | 'finishing'; response?: undefined; error?: undefined }
  | { status: 'done'; response: TResponse; error?: undefined }
  | { status: 'canceled'; response?: undefined; error?: undefined }
  | { status: 'error'; error: BlobError; response?: undefined }
);

export interface ServerUploadTaskOptions {
  route: string;
  headers?: HeadersProvider;
  body: XMLHttpRequestBodyInit;
  /** The File behind the body, when there is one. */
  file: File | null;
  /** Replaced by upload.onprogress, which counts the multipart envelope too. */
  total: number;
}

type Status = 'queued' | 'uploading' | 'finishing' | 'done' | 'canceled' | 'error';

let counter = 0;

/** One POST to a route you wrote: no begin, no end, no pause. Observable, and free of React. */
export class ServerUploadTask<TResponse = unknown> {
  readonly id = `p${++counter}-${clock.now().toString(36)}`;
  readonly file: File | null;

  private status: Status = 'queued';
  private loaded = 0;
  private total: number;
  private response: TResponse | undefined;
  private error: BlobError | undefined;
  private started = false;
  private readonly controller = new AbortController();
  private readonly listeners = new Set<() => void>();
  private cached: ServerUploadSnapshot<TResponse> | undefined;
  private dirty = false;
  private notifyQueued = false;
  private progressQueued = false;

  constructor(private readonly options: ServerUploadTaskOptions) {
    requireXhr();
    this.file = options.file;
    this.total = options.total;
  }

  snapshot(): ServerUploadSnapshot<TResponse> {
    if (this.cached) return this.cached;
    const done = this.status === 'done';
    const base = {
      loaded: done ? this.total : this.loaded,
      total: this.total,
      // 100% means sent, not stored: the bar sits there in status 'finishing' while the route
      // streams the body onward. That is the whole difference from a direct upload's percent.
      percent: done ? 100 : this.total > 0 ? Math.min(100, Math.floor((this.loaded / this.total) * 100)) : 0,
      pending: this.status === 'queued' || this.status === 'uploading' || this.status === 'finishing',
    };
    switch (this.status) {
      case 'done':
        this.cached = { ...base, status: 'done', response: this.response as TResponse };
        break;
      case 'error':
        this.cached = { ...base, status: 'error', error: this.error! };
        break;
      case 'canceled':
        this.cached = { ...base, status: 'canceled' };
        break;
      default:
        this.cached = { ...base, status: this.status };
    }
    return this.cached;
  }

  subscribe(onChange: () => void): () => void {
    this.listeners.add(onChange);
    return () => {
      this.listeners.delete(onChange);
    };
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    void this.run();
  }

  cancel(): boolean {
    if (this.status === 'done' || this.status === 'error' || this.status === 'canceled') return false;
    this.status = 'canceled';
    this.controller.abort();
    this.notify();
    return true;
  }

  private async run(): Promise<void> {
    this.status = 'uploading';
    this.notify();
    let authored: Record<string, string>;
    try {
      // The app's own hook. A throw from it ends the upload carrying that error, rather than being
      // reworded below as a route that could not be reached.
      authored = await resolveHeaders(this.options.headers);
    } catch (e) {
      if (this.isCanceled()) return;
      this.fail(BlobError.is(e) ? e : new BlobError('request_failed', { message: e instanceof Error ? e.message : String(e), status: 400, cause: e }));
      return;
    }
    // A queued request can be canceled while an asynchronous headers provider is still resolving.
    // Never send bytes after cancel() has reported success.
    if (this.isCanceled()) return;
    let res: XhrResponse;
    try {
      res = await sendXhr({
        method: 'POST',
        url: this.options.route,
        // No content-type: the browser writes the multipart boundary, or the Blob's own type.
        headers: authored,
        body: this.options.body,
        signal: this.controller.signal,
        onUploadProgress: (loaded, total) => {
          this.loaded = loaded;
          if (total > 0) this.total = total;
          this.progress();
        },
        onUploadDone: () => {
          if (this.status === 'uploading') this.status = 'finishing';
          this.notify();
        },
      });
    } catch (e) {
      if (this.isCanceled()) return;
      // A NetworkError, or an abort the browser made itself (page unload, window.stop()), is the
      // network. Anything else sendXhr throws is a bug, not a 503 to wait out.
      const network = e instanceof NetworkError;
      const said = network ? 'could not reach the route' : e instanceof Error ? e.message : String(e);
      this.fail(new BlobError('request_failed', { message: network ? USER_MESSAGE.offline : USER_MESSAGE.retry, hint: said, status: network || isAbort(e) ? 503 : undefined, cause: e }));
      return;
    }
    if (this.isCanceled()) return;

    let json: unknown;
    try {
      json = res.text ? JSON.parse(res.text) : undefined;
    } catch {
      json = undefined;
    }
    if (res.status >= 200 && res.status < 300) {
      // Handed back exactly as it arrived. An earlier version turned a string `blob.uploadedAt`
      // into a Date, which silently rewrote any app response that happened to have that shape.
      this.response = json as TResponse;
      this.status = 'done';
      this.notify();
      return;
    }
    // A route that answered with BlobError.toJSON() keeps its code, so callers can switch on
    // error.code instead of matching status numbers and message text.
    const authoredError = BlobError.fromJSON(json, res.status);
    if (authoredError) {
      this.fail(authoredError);
      return;
    }
    // The platform rejected the body before your route ran, so the 413 carries no code of its own.
    if (res.status === 413) {
      this.fail(new BlobError('too_large', { message: 'The file is too large', hint: PLATFORM_BODY_CAP_HINT }));
      return;
    }
    // A route that answered with a plain status still gets the code that status means.
    this.fail(fromRouteStatus(json, res));
  }

  private isCanceled(): boolean {
    return this.status === 'canceled';
  }

  private fail(error: BlobError): void {
    warnDev(error);
    this.error = error;
    this.status = 'error';
    this.notify();
  }

  // Everything but byte progress goes out on the next microtask, never on an animation frame: a
  // queue starts its next file and fires onDone off status changes, and a background tab paints no
  // frames.
  private notify(): void {
    this.cached = undefined;
    this.dirty = true;
    if (this.notifyQueued) return;
    this.notifyQueued = true;
    queueMicrotask(() => {
      this.notifyQueued = false;
      this.emit();
    });
  }

  /** Bytes on the wire: many events a second, so these are coalesced on clock.frame. */
  private progress(): void {
    this.cached = undefined;
    this.dirty = true;
    if (this.progressQueued) return;
    this.progressQueued = true;
    clock.frame(() => {
      this.progressQueued = false;
      this.emit();
    });
  }

  private emit(): void {
    if (!this.dirty) return;
    this.dirty = false;
    for (const listener of [...this.listeners]) listener();
  }
}
