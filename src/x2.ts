// The app's one door to the X2 SDK.  Every file of the app reaches the client it vendors in
// vendor/x2sdk through this module alone (office/hall.test.ts checks it), so a new SDK whose
// client API moves changes this file, and scripts/sdk-update.sh replaces vendor/x2sdk.
//
// It also names the reasons the client ends for, the way an operator acts on them: the one
// that matters on an upgrade is Bad_signature, the gateway refusing the protocol version this
// client speaks, since a gateway serves clients of its own protocol major alone.

export { Client, MessagesOf, TAIL, type ClientEvent, type Refusal } from '../vendor/x2sdk/lib_x2cli/client'
export { Reader, readStream, type StreamRead } from '../vendor/x2sdk/lib_x2cli/reader'
export { openWriter, ReopenedError, type Writer } from '../vendor/x2sdk/lib_x2cli/writer'
export { FetchFlags } from '../vendor/x2sdk/gen/x2_gen'
import { ReasonEnum } from '../vendor/x2sdk/gen/x2_gen'

// What the end of a client for REASON (an x2.Reason) means, and what to do about it; ERROR is
// the transport's error, when the client gave one.
export function EndText(reason: number, error = ''): string {
  let ret = `the X2 client ended, reason ${ReasonEnum[reason] ?? reason}`
  if (reason === ReasonEnum.Bad_signature) {
    ret = 'the X2 gateway refuses the protocol version of vendor/x2sdk: the server runs an SDK of another protocol major; run scripts/sdk-update.sh with the image the server runs'
  } else if (reason === ReasonEnum.Unauthorized) {
    ret = 'the X2 gateway refused the login: the token is wrong or its user is gone'
  } else if (reason === ReasonEnum.Gateway_unreachable) {
    ret = 'no X2 gateway answers: is X2 running? (systemctl status x2)'
  }
  return error ? `${ret} (${error})` : ret
}
