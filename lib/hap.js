'use strict';

/*
 * The pieces of AirPlay 2 that are not RTSP, ported from All2Play Audio (src/All2Play.Core/Raop, MIT, same author):
 * - SRP-6a client of the HomeKit pairing (3072 bit group of RFC 5054, g = 5, SHA-512; the transient pairing uses
 *   the user "Pair-Setup" and the password "3939"),
 * - TLV8 (values longer than 255 bytes are split into items of the same type),
 * - the encrypted channel after pairing (blocks of at most 1024 bytes: 2 byte length, also the AAD, ChaCha20-Poly1305,
 *   nonce = 4 zero bytes + 64 bit counter little endian),
 * - binary property lists (bplist00), the body format of SETUP.
 */

const crypto = require('node:crypto');

const PRIME_HEX =
    'FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DDEF9519B3CD3A4' +
    '31B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7EDEE386BFB5A899FA5AE9F24117C4' +
    'B1FE649286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB9ED52907' +
    '7096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3BE39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BC' +
    'BF6955817183995497CEA956AE515D2261898FA051015728E5A8AAAC42DAD33170D04507A33A85521ABDF1CBA64ECFB850458DBEF0A8AE' +
    'A71575D060C7DB3970F85A6E1E4C7ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864D87602733EC86A645' +
    '21F2B18177B200CBBE117577A615D6C770988C0BAD946E208E24FA074E5AB3143DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF';
const N_BYTES = Buffer.from(PRIME_HEX, 'hex');
const N = BigInt(`0x${PRIME_HEX}`);
const G = 5n;
const LENGTH = N_BYTES.length; // 384

/**
 * @param {Buffer} b - Big endian bytes
 * @returns {bigint} Unsigned value
 */
function fromBytes(b) {
    return b.length ? BigInt(`0x${b.toString('hex')}`) : 0n;
}

/**
 * @param {bigint} v - Unsigned value
 * @returns {Buffer} Big endian bytes, without leading zeros
 */
function toBytes(v) {
    let hex = v.toString(16);
    if (hex.length % 2) {
        hex = `0${hex}`;
    }
    return Buffer.from(hex, 'hex');
}

/**
 * @param {bigint} base - Base
 * @param {bigint} exp - Exponent
 * @param {bigint} mod - Modulus
 * @returns {bigint} base^exp mod mod
 */
function modPow(base, exp, mod) {
    let result = 1n;
    let b = ((base % mod) + mod) % mod;
    let e = exp;
    while (e > 0n) {
        if (e & 1n) {
            result = (result * b) % mod;
        }
        e >>= 1n;
        b = (b * b) % mod;
    }
    return result;
}

/**
 * @param {...Buffer} parts - Data
 * @returns {Buffer} SHA-512 of all parts
 */
function sha512(...parts) {
    const h = crypto.createHash('sha512');
    for (const p of parts) {
        h.update(p);
    }
    return h.digest();
}

/**
 * @param {Buffer} b - Bytes
 * @returns {Buffer} Left padded with zeros to the length of the prime
 */
function pad(b) {
    return b.length >= LENGTH ? b : Buffer.concat([Buffer.alloc(LENGTH - b.length), b]);
}

/** SRP-6a client as HomeKit / AirPlay 2 uses it. */
class SrpClient {
    /**
     * @param {string} user - User, "Pair-Setup"
     * @param {string} password - Password, "3939" for the transient pairing
     * @param {Buffer} [secret] - Private value a (tests); random otherwise
     */
    constructor(user, password, secret) {
        this.user = user;
        this.password = password;
        this.a = fromBytes(secret || crypto.randomBytes(32));
        this.publicKey = toBytes(modPow(G, this.a, N));
        /** @type {Buffer | null} */
        this.sessionKey = null;
        /** @type {Buffer | null} */
        this.m1 = null;
    }

    /**
     * The session key and the client proof from the salt and the public key of the device.
     *
     * @param {Buffer} salt - Salt
     * @param {Buffer} serverPublic - B
     * @returns {Buffer} Proof M1
     */
    computeProof(salt, serverPublic) {
        const B = fromBytes(serverPublic);
        if (B % N === 0n) {
            throw new Error('SRP: invalid key of the device');
        }
        const k = fromBytes(sha512(N_BYTES, pad(toBytes(G))));
        const u = fromBytes(sha512(pad(this.publicKey), pad(serverPublic)));
        const x = fromBytes(sha512(salt, sha512(Buffer.from(`${this.user}:${this.password}`))));
        const gx = modPow(G, x, N);
        const base = (((B - k * gx) % N) + N) % N;
        const S = modPow(base, this.a + u * x, N);
        this.sessionKey = sha512(toBytes(S));
        const hn = sha512(N_BYTES);
        const hg = sha512(toBytes(G));
        const xor = Buffer.alloc(hn.length);
        for (let i = 0; i < xor.length; i++) {
            xor[i] = hn[i] ^ hg[i];
        }
        this.m1 = sha512(xor, sha512(Buffer.from(this.user)), salt, this.publicKey, serverPublic, this.sessionKey);
        return this.m1;
    }

    /**
     * @param {Buffer} m2 - Proof of the device
     * @returns {boolean} It matches
     */
    verifyServerProof(m2) {
        if (!this.m1 || !this.sessionKey) {
            return false;
        }
        const expected = sha512(this.publicKey, this.m1, this.sessionKey);
        return m2.length === expected.length && crypto.timingSafeEqual(expected, m2);
    }
}

/** TLV8 types of the HomeKit pairing */
const TLV = {
    Method: 0,
    Identifier: 1,
    Salt: 2,
    PublicKey: 3,
    Proof: 4,
    EncryptedData: 5,
    State: 6,
    Error: 7,
    Flags: 19,
};

/**
 * @param {Array<[number, Buffer]>} items - Type and value
 * @returns {Buffer} TLV8
 */
function tlvEncode(items) {
    const out = [];
    for (const [type, value] of items) {
        let pos = 0;
        do {
            const n = Math.min(255, value.length - pos);
            out.push(Buffer.from([type, n]), value.subarray(pos, pos + n));
            pos += n;
        } while (pos < value.length);
    }
    return Buffer.concat(out);
}

/**
 * @param {Buffer} data - TLV8
 * @returns {Map<number, Buffer>} Values by type (split values joined)
 */
function tlvDecode(data) {
    /** @type {Map<number, Buffer>} */
    const result = new Map();
    let pos = 0;
    let last = -1;
    while (pos + 2 <= data.length) {
        const type = data[pos];
        const len = data[pos + 1];
        pos += 2;
        if (pos + len > data.length) {
            break;
        }
        const value = data.subarray(pos, pos + len);
        pos += len;
        const prev = result.get(type);
        result.set(type, last === type && prev ? Buffer.concat([prev, value]) : Buffer.from(value));
        last = type;
    }
    return result;
}

/**
 * @param {bigint} counter - Counter
 * @returns {Buffer} 12 byte nonce: 4 zero bytes + counter little endian
 */
function nonceOf(counter) {
    const n = Buffer.alloc(12);
    n.writeBigUInt64LE(counter, 4);
    return n;
}

/**
 * ChaCha20-Poly1305.
 *
 * @param {Buffer} key - 32 byte key
 * @param {Buffer} nonce - 12 byte nonce
 * @param {Buffer} plain - Plain text
 * @param {Buffer} aad - Additional data
 * @returns {{data: Buffer, tag: Buffer}} Ciphertext and 16 byte tag
 */
function seal(key, nonce, plain, aad) {
    const c = crypto.createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
    c.setAAD(aad, { plaintextLength: plain.length });
    const data = Buffer.concat([c.update(plain), c.final()]);
    return { data, tag: c.getAuthTag() };
}

/**
 * @param {Buffer} key - 32 byte key
 * @param {Buffer} nonce - 12 byte nonce
 * @param {Buffer} data - Ciphertext
 * @param {Buffer} tag - Tag
 * @param {Buffer} aad - Additional data
 * @returns {Buffer} Plain text; throws when the tag does not match
 */
function open(key, nonce, data, tag, aad) {
    const d = crypto.createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
    d.setAAD(aad, { plaintextLength: data.length });
    d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]);
}

/**
 * HKDF-SHA-512, 32 bytes.
 *
 * @param {Buffer} key - Input key
 * @param {string} salt - Salt
 * @param {string} info - Info
 * @returns {Buffer} Derived key
 */
function hkdf(key, salt, info) {
    return Buffer.from(crypto.hkdfSync('sha512', key, Buffer.from(salt), Buffer.from(info), 32));
}

/** One direction of the encrypted channel: frames of at most 1024 bytes. */
class HapCipher {
    /**
     * @param {Buffer} key - 32 byte key
     */
    constructor(key) {
        this.key = key;
        this.counter = 0n;
        this.raw = Buffer.alloc(0);
    }

    /**
     * @param {Buffer} plain - Data to send
     * @returns {Buffer} Frames
     */
    encrypt(plain) {
        const out = [];
        for (let pos = 0; pos < plain.length || (pos === 0 && plain.length === 0); pos += 1024) {
            const part = plain.subarray(pos, pos + 1024);
            const head = Buffer.alloc(2);
            head.writeUInt16LE(part.length);
            const { data, tag } = seal(this.key, nonceOf(this.counter++), part, head);
            out.push(head, data, tag);
            if (!plain.length) {
                break;
            }
        }
        return Buffer.concat(out);
    }

    /**
     * Takes received bytes and gives back the plain text of every complete frame.
     *
     * @param {Buffer} chunk - Received bytes
     * @returns {Buffer} Plain text (may be empty)
     */
    decrypt(chunk) {
        this.raw = Buffer.concat([this.raw, chunk]);
        const out = [];
        while (this.raw.length >= 2) {
            const n = this.raw.readUInt16LE(0);
            if (this.raw.length < 2 + n + 16) {
                break;
            }
            const head = this.raw.subarray(0, 2);
            const plain = open(
                this.key,
                nonceOf(this.counter++),
                this.raw.subarray(2, 2 + n),
                this.raw.subarray(2 + n, 2 + n + 16),
                head,
            );
            out.push(plain);
            this.raw = this.raw.subarray(2 + n + 16);
        }
        return Buffer.concat(out);
    }
}

// ---------------------------------------------------------------- binary plist

/**
 * @param {number} v - Value
 * @param {number} size - Bytes
 * @returns {Buffer} Big endian
 */
function sized(v, size) {
    const b = Buffer.alloc(size);
    let x = BigInt(v);
    for (let i = size - 1; i >= 0; i--) {
        b[i] = Number(x & 0xffn);
        x >>= 8n;
    }
    return b;
}

/**
 * @param {number} type - High nibble
 * @param {number} count - Count
 * @returns {Buffer} Marker with the count
 */
function marker(type, count) {
    if (count < 15) {
        return Buffer.from([type | count]);
    }
    const size = count <= 0xff ? 1 : count <= 0xffff ? 2 : 4;
    return Buffer.concat([Buffer.from([type | 0x0f, 0x10 | Math.log2(size)]), sized(count, size)]);
}

/**
 * Writes a binary property list. Values: plain objects, arrays, strings, integers (numbers), booleans, Buffers.
 *
 * @param {unknown} root - Value
 * @returns {Buffer} bplist00
 */
function plistWrite(root) {
    /** @type {unknown[]} */
    const objects = [];
    /** @type {number[][]} */
    const refs = [];
    const flatten = (/** @type {unknown} */ value) => {
        const index = objects.length;
        objects.push(value);
        refs.push([]);
        if (Array.isArray(value)) {
            refs[index] = value.map(v => flatten(v ?? ''));
        } else if (value && typeof value === 'object' && !Buffer.isBuffer(value)) {
            const entries = Object.entries(value);
            const keys = entries.map(([k]) => flatten(k));
            const values = entries.map(([, v]) => flatten(v ?? ''));
            refs[index] = [...keys, ...values];
        }
        return index;
    };
    flatten(root);
    const refSize = objects.length < 256 ? 1 : 2;
    /** @type {Buffer[]} */
    const parts = [Buffer.from('bplist00')];
    let pos = 8;
    const offsets = [];
    objects.forEach((value, i) => {
        offsets.push(pos);
        /** @type {Buffer} */
        let b;
        if (typeof value === 'boolean') {
            b = Buffer.from([value ? 0x09 : 0x08]);
        } else if (typeof value === 'number' || typeof value === 'bigint') {
            const v = BigInt(value);
            const size = v <= 0xffn ? 1 : v <= 0xffffn ? 2 : v <= 0xffffffffn ? 4 : 8;
            b = Buffer.concat([Buffer.from([0x10 | Math.log2(size)]), sized(Number(v), size)]);
        } else if (Buffer.isBuffer(value)) {
            b = Buffer.concat([marker(0x40, value.length), value]);
        } else if (typeof value === 'string') {
            // eslint-disable-next-line no-control-regex
            b = /^[\x00-\x7f]*$/.test(value)
                ? Buffer.concat([marker(0x50, value.length), Buffer.from(value, 'ascii')])
                : Buffer.concat([marker(0x60, value.length), Buffer.from(value, 'utf16le').swap16()]);
        } else if (Array.isArray(value)) {
            b = Buffer.concat([marker(0xa0, refs[i].length), ...refs[i].map(r => sized(r, refSize))]);
        } else if (value && typeof value === 'object') {
            b = Buffer.concat([marker(0xd0, refs[i].length / 2), ...refs[i].map(r => sized(r, refSize))]);
        } else {
            throw new Error(`plist: ${typeof value}`);
        }
        parts.push(b);
        pos += b.length;
    });
    const tableOffset = pos;
    const offsetSize = tableOffset < 256 ? 1 : tableOffset < 65536 ? 2 : 4;
    for (const o of offsets) {
        parts.push(sized(o, offsetSize));
    }
    const trailer = Buffer.alloc(32);
    trailer[6] = offsetSize;
    trailer[7] = refSize;
    trailer.writeBigUInt64BE(BigInt(objects.length), 8);
    trailer.writeBigUInt64BE(0n, 16);
    trailer.writeBigUInt64BE(BigInt(tableOffset), 24);
    parts.push(trailer);
    return Buffer.concat(parts);
}

/**
 * Reads a binary property list.
 *
 * @param {Buffer} data - bplist00
 * @returns {unknown} Value, null when it is none
 */
function plistRead(data) {
    if (!data || data.length < 40 || data.subarray(0, 6).toString('ascii') !== 'bplist') {
        return null;
    }
    const t = data.subarray(data.length - 32);
    const offsetSize = t[6];
    const refSize = t[7];
    const count = Number(t.readBigUInt64BE(8));
    const top = Number(t.readBigUInt64BE(16));
    const table = Number(t.readBigUInt64BE(24));
    const readSized = (/** @type {number} */ p, /** @type {number} */ size) => {
        let v = 0n;
        for (let i = 0; i < size; i++) {
            v = (v << 8n) | BigInt(data[p + i]);
        }
        return v;
    };
    const offsets = [];
    for (let i = 0; i < count; i++) {
        offsets.push(Number(readSized(table + i * offsetSize, offsetSize)));
    }
    /**
     * @param {number} index - Object index
     * @param {number} depth - Depth
     * @returns {unknown} Value
     */
    const read = (index, depth) => {
        if (depth > 32 || index >= offsets.length) {
            return null;
        }
        const p = offsets[index];
        const type = data[p] >> 4;
        const info = data[p] & 0x0f;
        let q = p + 1;
        const countOf = () => {
            if (info !== 0x0f) {
                return info;
            }
            const size = 1 << (data[q] & 0x0f);
            const c = Number(readSized(q + 1, size));
            q += 1 + size;
            return c;
        };
        switch (type) {
            case 0x0:
                return info === 0x09 ? true : info === 0x08 ? false : null;
            case 0x1: {
                const size = 1 << info;
                const v = readSized(q, Math.min(size, 8));
                return size === 8 ? Number(BigInt.asIntN(64, v)) : Number(v);
            }
            case 0x2:
                return info === 3 ? data.readDoubleBE(q) : data.readFloatBE(q);
            case 0x3:
                return data.readDoubleBE(q);
            case 0x4: {
                const c = countOf();
                return Buffer.from(data.subarray(q, q + c));
            }
            case 0x5: {
                const c = countOf();
                return data.subarray(q, q + c).toString('ascii');
            }
            case 0x6: {
                const c = countOf();
                return Buffer.from(data.subarray(q, q + c * 2))
                    .swap16()
                    .toString('utf16le');
            }
            case 0x8:
                return Number(readSized(q, info + 1));
            case 0xa: {
                const c = countOf();
                const list = [];
                for (let i = 0; i < c; i++) {
                    list.push(read(Number(readSized(q + i * refSize, refSize)), depth + 1));
                }
                return list;
            }
            case 0xd: {
                const c = countOf();
                /** @type {Record<string, unknown>} */
                const dict = {};
                for (let i = 0; i < c; i++) {
                    const key = String(read(Number(readSized(q + i * refSize, refSize)), depth + 1) ?? '');
                    dict[key] = read(Number(readSized(q + (c + i) * refSize, refSize)), depth + 1);
                }
                return dict;
            }
            default:
                return null;
        }
    };
    return read(top, 0);
}

/**
 * @param {unknown} o - Value of a plist
 * @returns {string} Text form for the log
 */
function describe(o) {
    if (o === null || o === undefined) {
        return 'null';
    }
    if (Buffer.isBuffer(o)) {
        return o.length <= 32 ? o.toString('hex').toUpperCase() : `<${o.length} bytes>`;
    }
    if (Array.isArray(o)) {
        return `[${o.map(describe).join(', ')}]`;
    }
    if (typeof o === 'object') {
        return `{${Object.entries(o)
            .map(([k, v]) => `${k}: ${describe(v)}`)
            .join(', ')}}`;
    }
    return String(o);
}

module.exports = {
    SrpClient,
    TLV,
    tlvEncode,
    tlvDecode,
    HapCipher,
    seal,
    open,
    nonceOf,
    hkdf,
    plistWrite,
    plistRead,
    describe,
    modPow,
    fromBytes,
    toBytes,
    N,
    G,
};
