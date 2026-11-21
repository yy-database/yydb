import { Client, type ConnectOptions } from './client.js';
import { ensureWire } from './wire.js';
import { openTcpTransport } from './tcp.js';
import { openWebSocketTransport } from './ws.js';
import { normalizeWsUrl } from './transport.js';
import { YydbError, YydbErrorCodes } from './errors.js';

export { Client } from './client.js';
export type { ConnectOptions } from './client.js';
export {
    initWire,
    ensureWire,
    MsgType,
    responseType,
    encodeFrame,
    decodeFrame,
    encodeAuthenticate,
    decodeAuthenticateOk,
    encodeSchemaEnsure,
    decodeSchemaEnsure,
    encodeKvGet,
    decodeKvGet,
    encodeKvPut,
    decodeKvPut,
    encodeMicroRegister,
    decodeMicroRegister,
    decodeMicroHostInvoke,
    encodeMicroHostInvokeOk,
    encodeScalarCall,
    decodeScalarCallOk,
    decodeSchemaGetOk,
    decodeKvGetOk,
    encodeErrorBody,
    decodeErrorBody,
} from './wire.js';
export type { Frame, MsgTypeCode, SchemaVersion, WireErrorBody } from './wire.js';
export { YydbError, YydbErrorCodes, YydbClientErrorCodes, isYydbError } from './errors.js';
export type { YydbErrorCode, YydbErrorOptions } from './errors.js';
export type { MicroHostHandler, Transport } from './transport.js';

function wantsWebSocket(endpoint: string): boolean {
    const trimmed = endpoint.trim();
    return trimmed.startsWith('ws://') || trimmed.startsWith('wss://');
}

/** Node entry: TCP by default; `ws://` uses WebSocket. Hello plus optional Authenticate. */
export async function connect(options: ConnectOptions | string): Promise<Client> {
    const endpoint = typeof options === 'string' ? options : options.endpoint;
    const token = typeof options === 'string' ? undefined : options.token;
    if (!endpoint.trim()) {
        throw new YydbError(YydbErrorCodes.clientInvalidEndpoint, 'empty serve endpoint', {
            operation: 'connect',
        });
    }
    await ensureWire();
    let transport;
    try {
        transport = wantsWebSocket(endpoint) ? await openWebSocketTransport(endpoint) : await openTcpTransport(endpoint);
    } catch (cause) {
        throw new YydbError(YydbErrorCodes.clientTransportFailure, `connect ${endpoint}: transport failed`, { operation: 'connect', cause });
    }
    const client = Client.fromTransport(wantsWebSocket(endpoint) ? normalizeWsUrl(endpoint) : endpoint, transport);
    await client.hello();
    if (token !== undefined) {
        await client.authenticate(token);
    }
    return client;
}
