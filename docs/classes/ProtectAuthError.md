[**unifi-protect**](../README.md)

***

[Home](../README.md) / ProtectAuthError

# Class: ProtectAuthError

Authentication failed: the controller refused the sign-in, an expired session could not be renewed, or a CSRF-token rotation did not complete. A refused sign-in
carries the controller's reason as `signInReason` when its answer named one, and its message names that reason in the library's words, which can be a condition
of the console rather than of the account, such as a console with no internet connection. Fatal because retrying with the same credentials reproduces the
failure until the account is corrected or the console's condition clears.

## Extends

- [`FatalError`](FatalError.md)

## Constructors

### Constructor

```ts
new ProtectAuthError(message, options?): ProtectAuthError;
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `message` | `string` |
| `options?` | \{ `cause?`: `unknown`; `signInReason?`: [`ProtectSignInReason`](../interfaces/ProtectSignInReason.md); `statusCode?`: `number`; \} |
| `options.cause?` | `unknown` |
| `options.signInReason?` | [`ProtectSignInReason`](../interfaces/ProtectSignInReason.md) |
| `options.statusCode?` | `number` |

#### Returns

`ProtectAuthError`

#### Overrides

`FatalError.constructor`

## Properties

| Property | Modifier | Type | Description |
| ------ | ------ | ------ | ------ |
| <a id="signinreason"></a> `signInReason` | `readonly` | \| [`ProtectSignInReason`](../interfaces/ProtectSignInReason.md) \| `undefined` | The controller's reason for refusing the sign-in, when the failure is a refused sign-in whose answer named one. |
| <a id="statuscode"></a> `statusCode` | `readonly` | `number` \| `undefined` | The HTTP status that triggered the classification, when the failure originated from a response: typically `401` for a request, and the login's own status for a refused sign-in, `403` for most reasons and `499` for an account that requires multi-factor authentication. |
