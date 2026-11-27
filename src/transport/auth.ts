/* Copyright(C) 2019-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * auth.ts: The authentication session for the UniFi Protect library - the UniFi OS credential handshake, CSRF rotation, and the 401-triggered relogin hook.
 */
import { ProtectAuthError, ProtectAuthorizationError } from "../shared/errors.ts";
import type { ProtectResponse, Transport } from "./http.ts";
import { isTransientStatus, responseOk } from "./http.ts";
import type { AuthReloginPayload } from "../shared/diagnostics.ts";
import type { IncomingHttpHeaders } from "node:http";
import type { ProtectLogging } from "../shared/logging.ts";
import type { ProtectSignInReason } from "../shared/errors.ts";
import { channels } from "../shared/diagnostics.ts";
import { isPlainObject } from "../protocol/realtime/plain-object.ts";
import { noopLog } from "../shared/logging.ts";
import { readJson } from "../shared/json.ts";

// The sentence a sign-in failure carries when there is no reason the library can name: a refusal whose answer names no code a log may quote, or only the generic
// AUTHENTICATION_FAILED, and a login whose handshake ended without a session. Its opening and its remedy also frame the sentence that names a code the vocabulary
// does not know, so the two read alike.
const SIGN_IN_FAILED_OPENING = "Unable to authenticate with the UniFi Protect controller";
const SIGN_IN_FAILED_REMEDY = "Please check the configured address, username, and password.";
const SIGN_IN_FAILED = SIGN_IN_FAILED_OPENING + ". " + SIGN_IN_FAILED_REMEDY;

// The shape of a refusal code a sentence may name: capitals, digits and underscores, the shape every UniFi OS sign-in code takes. A code of any other shape keeps
// the generic sentence, so a log quotes nothing of the controller's answer beyond a token of this shape.
const QUOTABLE_SIGN_IN_CODE = /^[A-Z0-9_]{1,64}$/;

// One refusal the controller names by its code: the kind of refusal it is, the clause that completes its sentence, and the remedy that follows where one helps.
interface SignInRefusal {

  readonly clause: string;
  readonly kind: "account" | "console" | "permission";
  readonly remedy?: string;
}

/* The refusals UniFi OS names, by the code its answer carries. The kind decides how a sentence opens and which class it throws: an `"account"` refusal is the
 * account's own standing, a `"permission"` refusal is an account the console admits but that may not use it and throws ProtectAuthorizationError, and a
 * `"console"` refusal is a condition of the console that kept it from checking the sign-in at all. A console condition still throws ProtectAuthError rather than a
 * request error, so a caller backs off from it on the refusal schedule: every retry posts the password, and whether UniFi OS counts such an attempt toward its
 * lockout cannot be seen.
 */
const SIGN_IN_REFUSALS: Readonly<Record<string, SignInRefusal>> = {

  AUTHENTICATION_FAILED_ACCOUNT_LOCKED: { clause: "the account is locked", kind: "account" },
  AUTHENTICATION_FAILED_ACCOUNT_NOT_EXIST_LOCALLY: { clause: "the account has no access to this console", kind: "permission" },
  AUTHENTICATION_FAILED_ACCOUNT_PENDING: { clause: "the account is pending activation", kind: "account" },
  AUTHENTICATION_FAILED_DIRECTORY_UNREACHABLE_LDAP: { clause: "the console cannot reach its directory server", kind: "console" },
  AUTHENTICATION_FAILED_INVALID_CREDENTIALS: { clause: "the username or password is incorrect", kind: "account",
    remedy: "Please check the configured username and password." },
  AUTHENTICATION_FAILED_NO_INTERNET: { clause: "the console has no internet connection", kind: "console" },
  AUTHENTICATION_FAILED_NTP_OUT_OF_SYNC: { clause: "the console's clock is out of sync", kind: "console" },
  AUTHENTICATION_FAILED_REACH_UI_DOMAIN: { clause: "the console cannot reach ui.com", kind: "console" },
  AUTHENTICATION_FAILED_USER_INVALID_PERMISSION: { clause: "the account has no access to this console", kind: "permission" },
  AUTHENTICATION_FAILED_USER_IS_DEACTIVATED: { clause: "the account is deactivated", kind: "account" },
  MFA_AUTH_REQUIRED: { clause: "the account requires multi-factor authentication, which this library cannot complete", kind: "account",
    remedy: "Please use a local UniFi OS account without multi-factor authentication." },
  USER_NOT_VERIFIED: { clause: "the account is not verified", kind: "account" }
};

/**
 * The credentials for a Protect controller. `host` is the controller's URL authority, the address without a scheme as a URL carries it: an IPv6 literal bracketed and
 * any port kept (e.g., `"192.168.1.1"` or `"[fe80::1]"`). The session derives the UniFi OS login URL from it and names the controller by it in the sign-in log.
 *
 * @category Transport
 */
export interface ProtectCredentials {

  host: string;
  password: string;
  username: string;
}

/**
 * Construction options for {@link AuthSession}. The session performs its handshake through the supplied {@link Transport}, which is the only dependency it holds -
 * the import points downward (`AuthSession` -> `Transport`), never the reverse.
 *
 * @category Transport
 */
export interface AuthSessionOptions {

  log?: ProtectLogging;
  transport: Transport;
}

/**
 * Read a single header value, normalizing undici's `string | string[] | undefined` shape to a string or `null`. Multi-value headers (the `Set-Cookie` shape) collapse
 * to their first entry, which is all the handshake needs - the session cookie is a single token.
 *
 * @param name    - The header name (matched case-insensitively).
 * @param headers - The response headers.
 *
 * @returns The header's first value, or `null` when absent or empty.
 */
function getHeader(name: string, headers: IncomingHttpHeaders): string | null {

  const raw = headers[name.toLowerCase()];

  if(!raw) {

    return null;
  }

  return Array.isArray(raw) ? (raw[0] ?? null) : raw;
}

/**
 * Read a login answer's status as a verdict on the credentials. A 4xx is the controller judging the request it was sent, except a status the transport reads as
 * transient: one in its retried set, which a controller rebooting or shedding load answers with (a 400 or a 404 mid-reboot among them), or a 429, its rate limit,
 * and neither says anything about the credentials. A 3xx or a 5xx says nothing about them at all.
 *
 * The status alone decides whether an answer is a refused sign-in, and so whether a caller backs off from it on the refusal schedule. UniFi OS answers a wrong
 * password, a deactivated account and a console with no internet alike with a 403, so the code its body carries chooses only the sentence and the class the
 * refusal throws, and a code arriving on a status that is no verdict, such as a 429, leaves that answer the request error it is.
 *
 * @param statusCode - The status the controller answered with.
 *
 * @returns `true` when the answer refuses the sign-in, `false` otherwise.
 */
function rejectedSignIn(statusCode: number): boolean {

  return (statusCode >= 400) && (statusCode <= 499) && !isTransientStatus(statusCode);
}

/**
 * Read the controller's reason from a refused login's body: a JSON record carrying a string `code` and a string `message`. The reason is built fresh from its code
 * and message alone rather than kept as the record they arrived in, because that record can carry more than a reason, the multi-factor answer a session cookie
 * beside them, and the error the reason goes on reaches every log the failure does.
 *
 * @param response - The refused login's answer.
 *
 * @returns The reason, or `undefined` when the body is not JSON, is not a record, or lacks a string `code` or a string `message`.
 */
function readSignInReason(response: ProtectResponse): ProtectSignInReason | undefined {

  const read = readJson(response.text());

  if(!read.parsed || !isPlainObject(read.value)) {

    return undefined;
  }

  const code = read.value["code"];
  const message = read.value["message"];

  return ((typeof code === "string") && (typeof message === "string")) ? { code, message } : undefined;
}

/**
 * Build the error a refused sign-in throws from the login answer its status read as a verdict. The controller's code chooses the sentence and the class: a code the
 * vocabulary names reads in the library's words and throws by its kind, {@link ProtectAuthorizationError} for an account that may not use the console and
 * {@link ProtectAuthError} for every other, while any other code of the quotable shape is named in an otherwise generic sentence. No code, a code of another
 * shape or the generic `AUTHENTICATION_FAILED` keeps the generic sentence. The controller's message never enters the sentence: it stays beside the code on the
 * error's `signInReason`, so a log quotes nothing of the controller's answer beyond a code of capitals, digits and underscores.
 *
 * @param response - The refused login's answer.
 *
 * @returns The sign-in error, carrying the sentence, the controller's reason when its answer named one, and the login's status.
 */
function refusedSignIn(response: ProtectResponse): ProtectAuthError | ProtectAuthorizationError {

  const signInReason = readSignInReason(response);
  const code = signInReason?.code;
  const options = { signInReason, statusCode: response.statusCode };

  if((code === undefined) || (code === "AUTHENTICATION_FAILED") || !QUOTABLE_SIGN_IN_CODE.test(code)) {

    return new ProtectAuthError(SIGN_IN_FAILED, options);
  }

  const refusal = SIGN_IN_REFUSALS[code];

  if(refusal === undefined) {

    return new ProtectAuthError(SIGN_IN_FAILED_OPENING + ", which refused the sign-in as " + code + ". " + SIGN_IN_FAILED_REMEDY, options);
  }

  const sentence = ((refusal.kind === "console") ? "The UniFi Protect controller could not check the sign-in because " :
    "The UniFi Protect controller refused the sign-in because ") + refusal.clause + "." + ((refusal.remedy !== undefined) ? (" " + refusal.remedy) : "");

  return (refusal.kind === "permission") ? new ProtectAuthorizationError(sentence, options) : new ProtectAuthError(sentence, options);
}

/**
 * Owns the authenticated session against a Protect controller: the UniFi OS credential handshake, the session cookie, the CSRF token and its rotation, and the
 * relogin used when a request comes back 401.
 *
 * The session composes {@link Transport} - it sends its handshake requests through the transport (so login traffic is pooled, timed, throttle-aware, and observable
 * like any other request) using `authRetry: false` so a handshake 401 cannot recurse back into relogin. It exposes the hooks the composition root wires in:
 * {@link AuthSession.authHeaders} (the cookie and CSRF headers stamped onto every authenticated request and every owned socket's upgrade) and
 * {@link AuthSession.reauthenticate} (the transport's `onUnauthorized` hook, told whether the request that met the 401 was the recovery probe). Because those hooks
 * are plain methods the transport and the sockets invoke through injected function references, neither `Transport` nor any socket imports `AuthSession`: the
 * dependency flows in one direction only.
 *
 * State is invalid-by-default: {@link AuthSession.isAuthenticated} is true only once every session-defining credential the controller requires is in hand.
 * There is no `Nullable` return on the surface - {@link AuthSession.login} resolves on success and throws on failure. A sign-in the controller refuses throws
 * {@link ProtectAuthError}, or {@link ProtectAuthorizationError} for an account that has no access to the console, from the first login and from a relogin
 * alike, each naming the controller's reason in the library's words and carrying the controller's code and message as its `signInReason`.
 *
 * @category Transport
 */
export class AuthSession {

  readonly #log: ProtectLogging;
  readonly #transport: Transport;

  // The session's cookie token, CSRF token, and the credentials retained from login (kept so the relogin hook can re-run the handshake without the caller
  // re-supplying them) are each null until a successful login.
  #cookie: string | null = null;
  #credentials: ProtectCredentials | null = null;
  #csrfToken: string | null = null;
  // The in-flight coalescing gate for relogin: the promise of the single handshake every overlapping caller shares, cleared when that run settles so no state
  // crosses from one run to the next.
  #reauthInFlight: Promise<boolean> | null = null;

  constructor(options: AuthSessionOptions) {

    this.#log = options.log ?? noopLog;
    this.#transport = options.transport;
  }

  /**
   * Whether the session currently holds a complete set of credentials (a session cookie and a CSRF token). Synchronous - safe on a hot path.
   */
  get isAuthenticated(): boolean {

    return (this.#cookie !== null) && (this.#csrfToken !== null);
  }

  /**
   * The headers to stamp on every authenticated request: the session cookie and the CSRF token, each included only when held. Wired into the transport and every
   * owned socket as their `getAuthHeaders` hook.
   *
   * @returns The auth headers, possibly empty before login completes.
   */
  authHeaders(): Record<string, string> {

    const headers: Record<string, string> = {};

    if(this.#cookie !== null) {

      headers["cookie"] = this.#cookie;
    }

    if(this.#csrfToken !== null) {

      headers["x-csrf-token"] = this.#csrfToken;
    }

    return headers;
  }

  /**
   * Authenticate with the controller. Retains the credentials for later relogin, performs the handshake - a fresh CSRF token read from the controller root, then one
   * login - and on failure throws.
   *
   * @param credentials - The controller address and account credentials.
   * @param opts        - Optional abort signal threaded through the handshake requests.
   *
   * @throws {@link ProtectAuthError} if the controller refuses the sign-in, naming its reason and carrying it as `signInReason` when its answer names one, or the
   *   handshake does not yield a cookie and CSRF token.
   * @throws {@link ProtectAuthorizationError} if the controller refuses the sign-in of an account that has no access to this console, carrying its reason.
   * @throws {@link ProtectRequestError} if the controller root answers with a readiness status or a rate limit, before any login is sent, or the login is answered
   *   with a status that is no verdict on the credentials, such as a readiness answer or a rate limit, which a reconnecting caller retries again later.
   */
  async login(credentials: ProtectCredentials, opts: { signal?: AbortSignal } = {}): Promise<void> {

    /* We snapshot the credentials rather than holding the caller's object. The handshake and the relogin's stale-session guard read this field long after login()
     * returns and compare it by reference to decide whether an in-flight handshake still belongs to the current session, so the session's identity needs to be its
     * own - independent of anything the caller later does with the object it passed us.
     */
    this.#credentials = { ...credentials };

    // A refused sign-in throws from the handshake itself, carrying the controller's reason, so a false return is a handshake that ended without a session for any
    // other reason: an answer missing its session cookie or CSRF token, or a session ended or replaced while this login ran.
    if(!(await this.#handshake({ probe: false, ...((opts.signal !== undefined) && { signal: opts.signal }) }))) {

      throw new ProtectAuthError(SIGN_IN_FAILED);
    }

    this.#log.info("Authenticated with the UniFi Protect controller.", { host: credentials.host, username: credentials.username });
  }

  /**
   * End the session and forget the credentials. After logout a fresh {@link AuthSession.login} is required; the relogin hook will not re-authenticate (there are no
   * credentials to use), which is the correct response to an explicit logout.
   */
  logout(): void {

    this.#cookie = null;
    this.#credentials = null;
    this.#csrfToken = null;
  }

  /**
   * Re-run the handshake with the retained credentials. Wired into the transport as its `onUnauthorized` hook: the transport invokes it when a request returns 401,
   * then retries the original request once if this resolves `true`, hands the 401 back if it resolves `false`, and throws whatever this rejects with.
   *
   * Concurrent calls coalesce into one handshake. Two requests in flight through one transport can both come back 401 and both invoke this hook, and running two
   * handshakes against each other would leave the cookie and CSRF token written by whichever finished last, which need not be the one whose token the controller
   * considers current. A call that joins a handshake already in flight shares its fate and its mark.
   *
   * @param opts - Whether the request that met the 401 was the connection-recovery probe. A probe's relogin sends every request of its handshake with the probe's
   *   mark, so the relogin reaches the controller through an open breaker as the probe itself did, and books what the controller answered.
   *
   * @returns `true` if re-authentication established a session, `false` if the controller accepted the sign-in without a complete session, there are no retained
   *   credentials, or the session was ended or replaced while the relogin ran.
   *
   * @throws The handshake's own failure, once the relogin's outcome is published: {@link ProtectAuthError} or {@link ProtectAuthorizationError} for a sign-in the
   *   controller refused, carrying its reason, {@link ProtectRequestError} for an answer that is no verdict on the credentials, a transport-level failure such as
   *   {@link ProtectNetworkError}, or {@link ProtectThrottledError} for a relogin the open breaker refused.
   */
  async reauthenticate(opts: { probe?: boolean } = {}): Promise<boolean> {

    if(this.#reauthInFlight !== null) {

      return this.#reauthInFlight;
    }

    const attempt = this.#reauthenticateOnce({ probe: opts.probe === true });

    this.#reauthInFlight = attempt;

    try {

      return await attempt;
    } finally {

      this.#reauthInFlight = null;
    }
  }

  /* One relogin run, shared by every caller that arrived while it was in flight, on the terms of the caller that started it: a request that joins a relogin already
   * in flight shares its fate and its mark. A recovery probe that joins the relogin of a gated request is therefore refused with it while the breaker cools, a trade
   * the monitor's next probe corrects with a relogin of its own.
   *
   * It resolves true when the handshake established a session, and the request that met the 401 is retried, and false when the controller accepted the sign-in
   * without a complete session, no credentials are held, or the session was ended or replaced while it ran, and that request is handed its own 401 back. A
   * handshake that throws met a refused sign-in, which throws the sign-in error carrying the controller's reason, or something other than a verdict on the
   * credentials - the breaker may be open, a network failure surfaces as the recoverable ProtectNetworkError and a readiness answer or a rate limit as
   * ProtectRequestError, and a failing or rebooting controller is often exactly the weather that produced the 401 - so that throw is published on the channel like
   * any other unsuccessful relogin and then rethrown, and the request that met the 401 throws the failure that ended its relogin rather than its own 401.
   */
  async #reauthenticateOnce(opts: { probe: boolean }): Promise<boolean> {

    let failure: { readonly error: unknown } | null = null;
    let success = false;

    // Re-run the handshake only when we still hold credentials - an explicit logout clears them, and there is then nothing to recover. Drop the session cookie and
    // the CSRF token first, so the relogin starts from no session: the transport stamps the session's headers beneath every request's own, so a retained token would
    // otherwise go out on a login the root gave none for.
    if(this.#credentials !== null) {

      this.#cookie = null;
      this.#csrfToken = null;

      try {

        success = await this.#handshake(opts);
      } catch(error) {

        failure = { error };
        this.#log.debug("The attempt to re-authenticate with the UniFi Protect controller could not be completed.", error);
      }
    }

    // Publish the relogin outcome before any failure is rethrown, so every run publishes exactly once, whatever ended it. It is the one record of the relogin itself:
    // the request that met the 401 shows it only through the answer it then returns or the failure it throws. Gated on subscribers so we build no payload when
    // nobody is listening.
    if(channels.authRelogin.hasSubscribers) {

      channels.authRelogin.publish({ success } satisfies AuthReloginPayload);
    }

    // The failure is held in a record rather than in a bare binding, so a handshake that threw a falsy value is still told apart from one that threw nothing.
    if(failure !== null) {

      throw failure.error;
    }

    return success;
  }

  /* Drop the session cookie after a handshake that did not complete, so the session holds no half-formed state between that handshake and the next. The
   * credentials are deliberately kept, because a failed handshake is not a reason to forget who we are.
   *
   * The write is conditioned on the session still being the one the handshake started from, for the same reason the success write is: a handshake can settle long
   * after the session it belongs to has been replaced. A fresh login does not wait behind an in-flight relogin, so a relogin that fails afterward would otherwise
   * clear a cookie that belongs to the login that replaced it - wiping a live session on the strength of a failure that was never about it.
   */
  #clearFailedSession(credentials: ProtectCredentials): void {

    if(this.#credentials !== credentials) {

      return;
    }

    this.#cookie = null;
  }

  /* Run the UniFi OS handshake: read a fresh CSRF token from the controller root, then post the login exactly once, carrying the root's token when it answered with
   * one and none otherwise, because the controller accepts a correct login sent without one. A wrong password therefore costs one attempt against a sign-in threshold
   * UniFi OS does not publish. On success, capture the rotated CSRF token (the controller returns it as X-Updated-CSRF-Token, falling back to X-CSRF-Token) and the
   * bare session cookie. Returns whether a complete session was established. Self-sufficient in its auth headers - it stamps the fetched token explicitly rather than
   * relying on the transport's getAuthHeaders hook being wired back to this same session. The fetched token is the handshake's own until the login succeeds: the
   * session writes only the token the login's answer carries.
   *
   * Among the login's non-2xx answers only one that judges the credentials is a refused sign-in: a 4xx that is neither a readiness answer nor a rate limit. It throws
   * the sign-in error its body's reason chooses, so the first login and a relogin alike surface why the controller refused, unless the session it belongs to was
   * ended or replaced while the login was in flight: such a refusal judged credentials the session no longer holds, so it returns false as a stale success does. A
   * readiness answer, a rate limit, a 3xx, or any other 5xx says nothing about the credentials, so each throws the error the transport classifies it as, and a
   * controller answering mid-reboot or shedding sign-ins is never reported as a wrong password. The controller root's answer is read by the same rule ahead of the
   * login: a readiness answer or a rate limit there throws before any password is sent, because a controller not ready to serve its root is not ready to judge a
   * sign-in.
   *
   * Every request the handshake sends carries the marks the caller hands it: its signal, and the probe's mark for a relogin a recovery probe triggered, which lets
   * that relogin through an open breaker as the probe was let through. The login carries the mark of its own because the root's answer need not close the breaker:
   * a root that answers a status of 500 or above outside the readiness set books a failure and re-arms the cooldown, yet hands the login no error to stop on.
   */
  async #handshake(opts: { probe: boolean; signal?: AbortSignal }): Promise<boolean> {

    const credentials = this.#credentials;

    if(credentials === null) {

      return false;
    }

    const marks = { probe: opts.probe, ...((opts.signal !== undefined) && { signal: opts.signal }) };
    const root = await this.#transport.send("https://" + credentials.host, { authRetry: false, method: "GET", ...marks });

    // A root answering with a readiness status or a rate limit means the controller is not ready to judge a sign-in, so its classified error surfaces before any
    // password is sent. Any other root answer that is not a 2xx yields no token, and the login goes without one.
    if(isTransientStatus(root.statusCode)) {

      root.ensureOk();
    }

    const fetchedToken = responseOk(root.statusCode) ? getHeader("x-csrf-token", root.headers) : null;

    // A logout, or a fresh login that does not wait behind a handshake in flight, may have ended or replaced the session while the root was read. The password then
    // belongs to a session that is over, so the handshake posts nothing, as the success write below discards a login that settles after the session changed.
    if(this.#credentials !== credentials) {

      return false;
    }

    // authRetry is false so a login 401 surfaces as the response rather than recursing into relogin.
    const response = await this.#transport.send("https://" + credentials.host + "/api/auth/login", {

      authRetry: false,
      body: JSON.stringify({ password: credentials.password, rememberMe: true, token: "", username: credentials.username }),
      headers: { "content-type": "application/json", ...((fetchedToken !== null) && { "x-csrf-token": fetchedToken }) },
      method: "POST",
      ...marks
    });

    // A login answered with anything but a 2xx ends the handshake, so the session is cleared first and a session that held a cookie never keeps it past a login the
    // controller did not accept. A refused sign-in then throws its sign-in error; every other answer throws its classified error from ensureOk, which throws for
    // every non-2xx.
    if(!responseOk(response.statusCode)) {

      this.#clearFailedSession(credentials);

      if(rejectedSignIn(response.statusCode)) {

        // A refusal that settles after its session was ended or replaced is no news to the session that replaced it, so it ends the handshake without a throw, as a
        // login the controller accepted is discarded below once the session has changed.
        if(this.#credentials !== credentials) {

          return false;
        }

        throw refusedSignIn(response);
      }

      response.ensureOk();
    }

    const csrfToken = getHeader("x-updated-csrf-token", response.headers) ?? getHeader("x-csrf-token", response.headers);
    const cookie = getHeader("set-cookie", response.headers);

    if((csrfToken !== null) && (cookie !== null)) {

      /* The controller accepted this login, but the session it belongs to may already be gone: a logout while the request was in flight ends the session
       * client-side without the controller ever hearing about it, and the login then succeeds regardless. Writing this session would silently re-arm a session the
       * caller explicitly ended, so a handshake whose credentials are no longer the current ones discards its result instead.
       */
      if(this.#credentials !== credentials) {

        return false;
      }

      // Keep only the token=value pair, stripping the cookie's attributes (Path, Expires, HttpOnly, ...) so subsequent requests send the bare value. indexOf +
      // substring keeps the result unambiguously a string, where split(";")[0] would type as string | undefined under noUncheckedIndexedAccess.
      const semicolonIndex = cookie.indexOf(";");

      this.#cookie = (semicolonIndex === -1) ? cookie : cookie.substring(0, semicolonIndex);
      this.#csrfToken = csrfToken;

      return true;
    }

    // The controller answered but without both halves of a session, which is a failed handshake however successful the status was.
    this.#clearFailedSession(credentials);

    return false;
  }
}
