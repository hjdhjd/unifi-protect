[**unifi-protect**](../README.md)

***

[Home](../README.md) / ProtectAuthorizationError

# Class: ProtectAuthorizationError

The credentials authenticated but lack the privilege the operation requires (typically a `403`; Protect reserves many operations for administrator accounts), or
the controller refused the sign-in of an account it knows but that has no access to this console, which carries the controller's reason as `signInReason`.
Fatal because the same account will keep being refused.

## Extends

- [`FatalError`](FatalError.md)

## Constructors

### Constructor

```ts
new ProtectAuthorizationError(message, options?): ProtectAuthorizationError;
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

`ProtectAuthorizationError`

#### Overrides

`FatalError.constructor`

## Properties

| Property | Modifier | Type | Description |
| ------ | ------ | ------ | ------ |
| <a id="signinreason"></a> `signInReason` | `readonly` | \| [`ProtectSignInReason`](../interfaces/ProtectSignInReason.md) \| `undefined` | The controller's reason for refusing the sign-in, when the failure is a refused sign-in whose answer named one. |
| <a id="statuscode"></a> `statusCode` | `readonly` | `number` \| `undefined` | The HTTP status that triggered the classification, when the failure originated from a response (typically `403`, a refused sign-in's included). |
