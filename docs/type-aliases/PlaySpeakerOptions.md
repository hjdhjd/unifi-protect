[**unifi-protect**](../README.md)

***

[Home](../README.md) / PlaySpeakerOptions

# Type Alias: PlaySpeakerOptions

```ts
type PlaySpeakerOptions = 
  | {
  repeatTimes?: undefined;
  ringtoneId?: undefined;
  signal?: AbortSignal;
  volume?: undefined;
}
  | {
  repeatTimes: number;
  ringtoneId?: string;
  signal?: AbortSignal;
  volume: number;
};
```

Options for [Chime.playSpeaker](../interfaces/Chime.md#playspeaker). The ringtone and playback fields (`repeatTimes`, `ringtoneId`, `volume`) map 1:1 to the controller's `play-speaker` payload,
and the controller accepts two shapes of it: omit all of them to play the chime's first built-in ringtone at the chime's own `volume` and `repeatTimes`, or supply
`volume` and `repeatTimes` together, with `ringtoneId` optional beside them. The type admits only those shapes, so a TypeScript caller cannot write another
combination, and a JavaScript caller that sends one gets the controller's refusal as a [ProtectRequestError](../classes/ProtectRequestError.md). `signal` is the client-side abort signal for the
request and is never sent to the controller.

To play a doorbell's ring the way the controller plays it on a press, take that doorbell's entry from the read-through `chime.config.ringSettings` and pass its
`ringtoneId`, `volume` and `repeatTimes` here. The chime holds one entry per paired doorbell, keyed by `cameraId`. That join is deliberately left to the consumer:
which doorbell's entry to use and what to fall back to when none matches are policy decisions the library does not make on the caller's behalf, and a command that
read state internally would be a second, invisible reader of `ringSettings`.

## Union Members

### Type Literal

```ts
{
  repeatTimes?: undefined;
  ringtoneId?: undefined;
  signal?: AbortSignal;
  volume?: undefined;
}
```

***

### Type Literal

```ts
{
  repeatTimes: number;
  ringtoneId?: string;
  signal?: AbortSignal;
  volume: number;
}
```

| Name | Type | Description |
| ------ | ------ | ------ |
| `repeatTimes` | `number` | How many times to repeat the ringtone. Supply it together with `volume`, or omit both to use the chime's own repeat count and volume. |
| `ringtoneId?` | `string` | The id of the ringtone to play (from the controller's `ringtones` list), supplied alongside `volume` and `repeatTimes`. Omit it to play the chime's first built-in ringtone, which the controller also plays in place of a ringtone the chime does not have loaded. |
| `signal?` | `AbortSignal` | - |
| `volume` | `number` | The playback volume, 0-100. Supply it together with `repeatTimes`, or omit both to use the chime's own volume and repeat count. |
