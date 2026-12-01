// Binary shape of the `__yydb/v0/row/*` values written by the query codec.
// Tests read the stored tags here to assert placement decisions on the bytes
// the database actually keeps, not on a JSON projection of them.

import type { Database } from "@yydb/yydb";

/**
 * Durable field ids of one declared table, mapped to their display names.
 *
 * Row records written with the field-id flag carry ids instead of names, so
 * every raw-row assertion resolves the ids through the published catalog.
 */
export async function fieldIdentities(database: Database, table: string): Promise<Map<number, string>> {
    const tables = await database.schemaTables();
    const declared = tables.find((entry) => entry.name === table);
    if (!declared) {
        throw new Error(`table \`${table}\` is not declared by the published schema`);
    }
    return new Map(declared.fields.map((field) => [field.fieldId, field.name] as const));
}

export const ROW_CODEC_VERSION = 4;

/** Row flag: the key table carries durable field ids instead of names. */
export const ROW_FLAG_FIELD_IDS = 0b0000_0001;

export const TAG_BOOL = 0x01;
export const TAG_I64 = 0x02;
export const TAG_F64 = 0x03;
export const TAG_TEXT = 0x04;
export const TAG_UUID = 0x05;
export const TAG_DATE = 0x06;
export const TAG_TIME = 0x07;
export const TAG_TIMESTAMP = 0x08;
export const TAG_DECIMAL = 0x09;
export const TAG_BYTES = 0x0a;
export const TAG_VECTOR = 0x0b;
export const TAG_OBJECT = 0x0c;
export const TAG_FILE = 0x0d;
export const TAG_LIST = 0x0e;
export const TAG_NESTED_ROW = 0x0f;
export const TAG_U64 = 0x10;
export const TAG_UNITE = 0x11;
export const TAG_STRUCTURE = 0x12;
export const TAG_NAMED_ROW = 0x13;

/** One stored column: its value tag and the payload bytes that follow it. */
export interface StoredColumn {
    readonly tag: number;
    readonly bytes: Buffer;
}

/**
 * Decodes the column names and value tags of one stored row.
 *
 * The v4 layout is `version | flags | revision | table id | u16 column count |
 * keys | null bitmap | values`. When the field-id flag is set the key table
 * carries `u64` durable field ids and the display names live in the schema
 * directory, so this byte-level helper refuses instead of guessing.
 */
export function decodeStoredRow(row: Uint8Array, fieldNames?: ReadonlyMap<number, string>): Map<string, StoredColumn> {
    const bytes = Buffer.from(row);
    const version = bytes[0];
    if (version !== ROW_CODEC_VERSION) {
        throw new Error(`stored row uses codec version ${version}, expected ${ROW_CODEC_VERSION}`);
    }
    let offset = 1;
    const flags = bytes[offset];
    offset += 1;
    offset += 4; // layout revision
    offset += 8; // durable table id
    const columns = bytes.readUInt16LE(offset);
    offset += 2;
    const fieldKeyed = (flags & ROW_FLAG_FIELD_IDS) !== 0;

    const names: string[] = [];
    if (fieldKeyed) {
        if (!fieldNames) {
            throw new Error("stored row is field-id keyed; pass the table's durable field identities");
        }
        for (let index = 0; index < columns; index += 1) {
            const fieldId = Number(bytes.readBigUInt64LE(offset));
            offset += 8;
            const name = fieldNames.get(fieldId);
            if (name === undefined) {
                throw new Error(`stored row names field id ${fieldId}, which the table does not declare`);
            }
            names.push(name);
        }
    } else {
        for (let index = 0; index < columns; index += 1) {
            const length = bytes.readUInt32LE(offset);
            offset += 4;
            names.push(bytes.toString("utf8", offset, offset + length));
            offset += length;
        }
    }

    const bitmapLength = Math.ceil(columns / 8);
    const bitmap = bytes.subarray(offset, offset + bitmapLength);
    offset += bitmapLength;

    const decoded = new Map<string, StoredColumn>();
    for (let index = 0; index < columns; index += 1) {
        const name = names[index];
        if ((bitmap[Math.floor(index / 8)] & (1 << (index % 8))) !== 0) {
            decoded.set(name, { tag: 0, bytes: Buffer.alloc(0) });
            continue;
        }
        const tag = bytes[offset];
        const end = valueEnd(bytes, offset + 1, tag);
        // Text and octets keep a u32 length prefix on the wire; the helper
        // exposes only the payload so assertions compare the stored content.
        const prefix = tag === TAG_TEXT || tag === TAG_BYTES ? 4 : 0;
        decoded.set(name, { tag, bytes: bytes.subarray(offset + 1 + prefix, end) });
        offset = end;
    }
    return decoded;
}

/**
 * Byte offset just past one tagged value whose payload starts at `offset`.
 *
 * Mirrors the engine's tag table; a tag whose length depends on the schema
 * directory fails closed instead of desynchronizing the walk.
 */
function valueEnd(bytes: Buffer, offset: number, tag: number): number {
    switch (tag) {
        case TAG_BOOL:
            return offset + 1;
        case TAG_I64:
        case TAG_F64:
        case TAG_TIME:
        case TAG_TIMESTAMP:
        case TAG_U64:
            return offset + 8;
        case TAG_DATE:
            return offset + 4;
        case TAG_UUID:
            return offset + 16;
        case TAG_DECIMAL:
            return offset + 18;
        case TAG_TEXT:
        case TAG_BYTES:
            return offset + 4 + bytes.readUInt32LE(offset);
        case TAG_VECTOR:
            return offset + 2 + 4 + bytes.readUInt32LE(offset + 2);
        case TAG_OBJECT:
            return offset + 2 + 32 + 8;
        case TAG_FILE: {
            let cursor = offset + 32 + 8; // digest + octets
            const flags = bytes[cursor];
            cursor += 1;
            if ((flags & 0b01) !== 0) {
                cursor += 4 + bytes.readUInt32LE(cursor);
            }
            if ((flags & 0b10) !== 0) {
                cursor += 4 + bytes.readUInt32LE(cursor);
            }
            return cursor + 32 + 8; // manifest hash + size
        }
        case TAG_LIST: {
            const count = bytes.readUInt32LE(offset);
            let cursor = offset + 4;
            for (let index = 0; index < count; index += 1) {
                const nested = bytes[cursor];
                cursor = valueEnd(bytes, cursor + 1, nested);
            }
            return cursor;
        }
        case TAG_NESTED_ROW: {
            const count = bytes.readUInt32LE(offset);
            let cursor = offset + 4;
            for (let index = 0; index < count; index += 1) {
                const length = bytes.readUInt32LE(cursor);
                cursor += 4 + length;
                const nested = bytes[cursor];
                cursor = valueEnd(bytes, cursor + 1, nested);
            }
            return cursor;
        }
        case TAG_UNITE:
        case TAG_STRUCTURE:
        case TAG_NAMED_ROW:
            throw new Error(`value tag ${tag} needs the schema directory to size`);
        default:
            throw new Error(`stored row carries unknown value tag ${tag}`);
    }
}
