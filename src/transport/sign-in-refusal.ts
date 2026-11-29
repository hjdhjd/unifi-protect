/* Copyright(C) 2019-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * sign-in-refusal.ts: The words a refused sign-in is told in - the clause each code UniFi OS refuses a sign-in with reads as, and the remedy that follows it.
 */

/* This module is the library's vocabulary of refused sign-ins, held apart from the authentication session that throws them. The session words the errors it throws
 * from it, and the connection monitor words the line it logs for a refused sign-in from it, so a refusal the vocabulary names is told in its own clause wherever
 * the library tells it. It is code that holds no connection, no timer and no state, which is what lets the monitor read it without importing the session, which
 * holds a connection.
 *
 * The controller's own message never enters a sentence: a sentence names a refusal in the library's words, and the only text of the controller's it may carry is a
 * code of the quotable shape.
 */

/**
 * The remedy for a sign-in failure the library can name no reason for: a refusal whose answer names no code a log may quote, only the generic
 * `AUTHENTICATION_FAILED` or a code the vocabulary does not name, and a login whose handshake ended without a session.
 */
export const SIGN_IN_FAILED_REMEDY = "Please check the configured address, username, and password.";

// The clause a refusal the vocabulary does not name reads as, which completes a sentence as every named refusal's clause does.
const UNNAMED_SIGN_IN_CLAUSE = "the sign-in was refused";

// The shape of a refusal code a sentence may name: capitals, digits and underscores, the shape every UniFi OS sign-in code takes. A code of any other shape keeps
// the generic sentence, so a log quotes nothing of the controller's answer beyond a token of this shape.
const QUOTABLE_SIGN_IN_CODE = /^[A-Z0-9_]{1,64}$/;

/**
 * One refusal the controller names by its code: the kind of refusal it is, the clause that completes its sentence, and the remedy that follows where one helps.
 */
export interface SignInRefusal {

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
 * A refused sign-in in the library's words: the refusal the vocabulary names its code as, or an `"unnamed"` refusal, which reads in the generic clause and remedy
 * and carries its code when that code is one a sentence may name.
 */
export type SignInRefusalReading = SignInRefusal | { readonly clause: string; readonly code: string | undefined; readonly kind: "unnamed"; readonly remedy: string };

/**
 * Read a refused sign-in's code into the library's words. A code of the quotable shape that the vocabulary names reads as its refusal. Every other refusal reads as
 * unnamed, in the clause "the sign-in was refused" and the generic remedy, carrying the code for a sentence to name when it has the quotable shape and is not the
 * generic `AUTHENTICATION_FAILED`, which names no reason at all.
 *
 * Pure: no state, no clock and no logging.
 *
 * @param code - The code the controller's answer carried, as a sign-in error's `signInReason` holds it, or `undefined` when the answer named none.
 *
 * @returns The refusal in the library's words.
 */
export function readSignInRefusal(code: string | undefined): SignInRefusalReading {

  // Only a code of the quotable shape is read against the vocabulary, so the lookup never meets a name the object prototype carries.
  const quotable = ((code !== undefined) && QUOTABLE_SIGN_IN_CODE.test(code)) ? code : undefined;
  const named = (quotable === undefined) ? undefined : SIGN_IN_REFUSALS[quotable];

  return named ?? { clause: UNNAMED_SIGN_IN_CLAUSE, code: (quotable === "AUTHENTICATION_FAILED") ? undefined : quotable, kind: "unnamed",
    remedy: SIGN_IN_FAILED_REMEDY };
}
