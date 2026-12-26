importScripts('./document-identity.js' + self.location.search);

let pdfLibLoaded = false;
function ensurePdfLib() {
    if (!pdfLibLoaded) {
        importScripts('../lib/pdf-lib.min.js');
        pdfLibLoaded = true;
    }
}

const fpMemoryCache = new Map(); // fastSig -> 32-hex fingerprint
const FP_MEM_CACHE_MAX = 256;

function rememberFastSig(fastSig, fp) {
    if (!fastSig || !/^[a-f0-9]{32}$/i.test(fp || '')) return;
    const clean = fp.toLowerCase();
    fpMemoryCache.delete(fastSig);
    fpMemoryCache.set(fastSig, clean);
    while (fpMemoryCache.size > FP_MEM_CACHE_MAX) {
        fpMemoryCache.delete(fpMemoryCache.keys().next().value);
    }
}

function encodeUtf8ToHex(str) {
    const bytes = new TextEncoder().encode(str);
    const hex = new Array(bytes.length);
    for (let i = 0; i < bytes.length; i++) {
        hex[i] = bytes[i].toString(16).padStart(2, '0');
    }
    return hex.join('');
}

function decodeHexJson(hexStr) {
    const clean = String(hexStr || '').replace(/\s+/g, '');
    if (!clean) return {};
    const len = clean.length & ~1;
    const bytes = new Uint8Array(len / 2);
    for (let i = 0; i < len; i += 2) {
        bytes[i / 2] = parseInt(clean.substring(i, i + 2), 16);
    }
    return JSON.parse(new TextDecoder().decode(bytes));
}

// Fast sparse content signature:
// - <= 4 MiB: exact full-file SHA-256 (zero collision risk even on synthetic fixtures)
// - > 4 MiB: SHA-256 over file byte length + 16 evenly-spaced 64 KiB slices (1 MiB total read)
async function computeFastBlobSignature(blob) {
    if (!blob || typeof blob.size !== 'number') return '';
    const size = blob.size;
    if (size <= 4 * 1024 * 1024) {
        const full = await blob.arrayBuffer();
        return 'full:' + size + ':' + (await readerContentHash(full));
    }
    const chunkSize = 65536;
    const sampleCount = 16;
    const totalBytes = 16 + chunkSize * sampleCount;
    const combined = new Uint8Array(totalBytes);
    const headerText = new TextEncoder().encode(String(size).padStart(16, '0'));
    combined.set(headerText.subarray(0, 16), 0);
    const maxStart = size - chunkSize;
    const slices = [];
    for (let i = 0; i < sampleCount; i++) {
        const start = Math.floor((maxStart * i) / (sampleCount - 1));
        slices.push(blob.slice(start, start + chunkSize).arrayBuffer());
    }
    const buffers = await Promise.all(slices);
    for (let i = 0; i < sampleCount; i++) {
        combined.set(new Uint8Array(buffers[i]), 16 + i * chunkSize);
    }
    return 'sparse:' + size + ':' + (await readerContentHash(combined.buffer));
}

function extractBalancedDictLatin1(str, fromPos = 0) {
    const idx = str.indexOf('<<', fromPos);
    if (idx < 0) return null;
    const n = str.length;
    let pos = idx + 2;
    let depth = 1;
    let inLit = 0;
    while (pos < n && depth > 0) {
        const c = str.charCodeAt(pos);
        if (inLit > 0) {
            if (c === 0x5c) { pos += 2; continue; }
            if (c === 0x28) inLit++;
            else if (c === 0x29) inLit--;
            pos++;
            continue;
        }
        if (c === 0x25) {
            const nl = str.indexOf('\n', pos);
            const rl = str.indexOf('\r', pos);
            if (nl < 0 && rl < 0) break;
            pos = (nl < 0 ? rl : rl < 0 ? nl : Math.min(nl, rl)) + 1;
            continue;
        }
        if (c === 0x28) { inLit = 1; pos++; continue; }
        if (c === 0x3c) {
            if (pos + 1 < n && str.charCodeAt(pos + 1) === 0x3c) {
                depth++; pos += 2; continue;
            }
            const gt = str.indexOf('>', pos + 1);
            if (gt < 0) return null;
            pos = gt + 1;
            continue;
        }
        if (c === 0x3e && pos + 1 < n && str.charCodeAt(pos + 1) === 0x3e) {
            depth--; pos += 2;
            if (depth === 0) return { inner: str.slice(idx + 2, pos - 2), start: idx, end: pos };
            continue;
        }
        pos++;
    }
    return null;
}

function bytesToLatin1(u8) {
    const CHUNK = 32768;
    if (u8.length <= CHUNK) return String.fromCharCode.apply(null, u8);
    const parts = [];
    for (let i = 0; i < u8.length; i += CHUNK) {
        parts.push(String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK)));
    }
    return parts.join('');
}

async function inflateBytes(rawU8) {
    if (typeof DecompressionStream !== 'function') return null;
    for (const fmt of ['deflate', 'deflate-raw']) {
        try {
            const ds = new DecompressionStream(fmt);
            const writer = ds.writable.getWriter();
            const writeDone = writer.write(rawU8).then(() => writer.close()).catch(() => {});
            const chunks = [];
            const reader = ds.readable.getReader();
            let total = 0;
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                chunks.push(value);
                total += value.byteLength;
            }
            await writeDone;
            const out = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) { out.set(c, off); off += c.byteLength; }
            return out;
        } catch (_) {}
    }
    return null;
}

function decodePngPredictorJS(raw, columns, predictor) {
    if (predictor > 1 && predictor < 10) return null; // TIFF Predictor 2 -> fall back to pdf-lib
    if (predictor < 10 || columns <= 0) return raw;
    const rowLen = columns + 1;
    if (raw.length % rowLen !== 0) return raw;
    const rows = raw.length / rowLen;
    const out = new Uint8Array(rows * columns);
    let prev = new Uint8Array(columns);
    for (let r = 0; r < rows; r++) {
        const base = r * rowLen;
        const filt = raw[base];
        const row = raw.slice(base + 1, base + rowLen);
        if (filt === 1) {
            for (let i = 1; i < columns; i++) row[i] = (row[i] + row[i - 1]) & 0xff;
        } else if (filt === 2) {
            for (let i = 0; i < columns; i++) row[i] = (row[i] + prev[i]) & 0xff;
        } else if (filt === 3) {
            for (let i = 0; i < columns; i++) {
                const left = i > 0 ? row[i - 1] : 0;
                row[i] = (row[i] + ((left + prev[i]) >> 1)) & 0xff;
            }
        } else if (filt === 4) {
            for (let i = 0; i < columns; i++) {
                const a = i > 0 ? row[i - 1] : 0;
                const b = prev[i];
                const c = i > 0 ? prev[i - 1] : 0;
                const p = a + b - c;
                const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
                const pr = (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
                row[i] = (row[i] + pr) & 0xff;
            }
        }
        out.set(row, r * columns);
        prev = row;
    }
    return out;
}

function readBigEndianInt(u8, off, len) {
    let val = 0;
    for (let i = 0; i < len; i++) val = val * 256 + u8[off + i];
    return val;
}

async function resolveInfoOffsetFromXRefStream(blob, xrefOffset, size) {
    const firstLen = Math.min(262144, size - xrefOffset);
    let xrefU8 = new Uint8Array(await blob.slice(xrefOffset, xrefOffset + firstLen).arrayBuffer());
    let xrefStr = bytesToLatin1(xrefU8);
    if (!/^\s*\d+\s+\d+\s+obj\b/.test(xrefStr)) return null;
    const dict = extractBalancedDictLatin1(xrefStr, 0);
    if (!dict || !/\/Type\s*\/XRef\b/.test(dict.inner)) return null;
    if (/\/Encrypt\b/.test(dict.inner)) return null;
    const infoRefMatch = /\/Info\s+(\d+)\s+(\d+)\s+R\b/.exec(dict.inner);
    if (!infoRefMatch) {
        if (/\/Prev\b/.test(dict.inner)) return null;
        return { noInfo: true };
    }
    const targetObjNum = Number(infoRefMatch[1]);
    const lenMatch = /\/Length\s+(\d+)(?!\s+\d+\s+R)\b/.exec(dict.inner);
    if (lenMatch) {
        const needed = dict.end + Number(lenMatch[1]) + 64;
        if (needed > xrefU8.length && needed <= 8 * 1024 * 1024) {
            xrefU8 = new Uint8Array(await blob.slice(xrefOffset, Math.min(size, xrefOffset + needed)).arrayBuffer());
            xrefStr = bytesToLatin1(xrefU8);
        }
    }
    const stmHead = /^\s*stream(?:\r\n|\n)/.exec(xrefStr.slice(dict.end));
    if (!stmHead) return null;
    const streamStart = dict.end + stmHead[0].length;
    let rawStream;
    if (lenMatch) {
        rawStream = xrefU8.subarray(streamStart, streamStart + Number(lenMatch[1]));
    } else {
        const endIdx = xrefStr.indexOf('endstream', streamStart);
        if (endIdx < 0) return null;
        let end = endIdx;
        if (end >= 2 && xrefU8[end - 2] === 13 && xrefU8[end - 1] === 10) end -= 2;
        else if (end >= 1 && (xrefU8[end - 1] === 10 || xrefU8[end - 1] === 13)) end -= 1;
        rawStream = xrefU8.subarray(streamStart, end);
    }
    let decoded = rawStream;
    const filtM = /\/Filter\s*(?:\[\s*)?\/([A-Za-z0-9_]+)/.exec(dict.inner);
    if (filtM) {
        if (filtM[1] !== 'FlateDecode') return null;
        decoded = await inflateBytes(rawStream);
        if (!decoded) return null;
        const predM = /\/Predictor\s+(\d+)/.exec(dict.inner);
        if (predM) {
            const colsM = /\/Columns\s+(\d+)/.exec(dict.inner);
            decoded = decodePngPredictorJS(decoded, colsM ? Number(colsM[1]) : 1, Number(predM[1]));
        }
    }
    const wM = /\/W\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(dict.inner);
    if (!wM) return null;
    const w0 = Number(wM[1]), w1 = Number(wM[2]), w2 = Number(wM[3]);
    const stride = w0 + w1 + w2;
    if (!(stride > 0)) return null;
    const sizeM = /\/Size\s+(\d+)/.exec(dict.inner);
    const totalSize = sizeM ? Number(sizeM[1]) : 0;
    const idxM = /\/Index\s*\[([^\]]+)\]/.exec(dict.inner);
    const subsections = [];
    if (idxM) {
        const nums = idxM[1].trim().split(/\s+/).map(Number).filter(Number.isFinite);
        for (let i = 0; i + 1 < nums.length; i += 2) subsections.push([nums[i], nums[i + 1]]);
    } else {
        subsections.push([0, totalSize]);
    }
    let pos = 0;
    for (const [startObj, count] of subsections) {
        for (let k = 0; k < count; k++) {
            if (pos + stride > decoded.length) break;
            const t = w0 > 0 ? readBigEndianInt(decoded, pos, w0) : 1;
            const f1 = w1 > 0 ? readBigEndianInt(decoded, pos + w0, w1) : 0;
            pos += stride;
            if (startObj + k === targetObjNum) {
                return t === 1 && f1 > 0 && f1 < size ? { infoOffset: f1 } : null;
            }
        }
    }
    return null;
}

async function tryFastReadFromBlobTail(blob) {
    if (!blob || typeof blob.slice !== 'function' || blob.size < 32) return null;
    const size = blob.size;
    const tailLen = Math.min(size, 65536);
    const tailBuf = await blob.slice(size - tailLen, size).arrayBuffer();
    const tailStr = bytesToLatin1(new Uint8Array(tailBuf));

    const sxRe = /startxref\s+(\d+)\s+%%EOF/g;
    let m, lastStartXref = -1;
    while ((m = sxRe.exec(tailStr)) !== null) {
        lastStartXref = Number(m[1]);
    }
    if (!(lastStartXref >= 0 && lastStartXref < size)) return null;

    let infoOffset = -1;
    const xrefSliceLen = Math.min(262144, size - lastStartXref);
    const xrefStr = bytesToLatin1(new Uint8Array(await blob.slice(lastStartXref, lastStartXref + xrefSliceLen).arrayBuffer()));

    if (/^\s*xref\b/.test(xrefStr)) {
        // Classic ASCII xref + trailer fast path (unencrypted)
        const trIdx = xrefStr.indexOf('trailer');
        if (trIdx < 0) return null;
        const trDict = extractBalancedDictLatin1(xrefStr, trIdx + 7);
        if (!trDict || /\/Encrypt\b/.test(trDict.inner)) return null;
        if (/\/Prev\b/.test(trDict.inner) && !/\/Info\s+\d+\s+\d+\s+R\b/.test(trDict.inner)) return null;

        const infoRefMatch = /\/Info\s+(\d+)\s+(\d+)\s+R\b/.exec(trDict.inner);
        if (!infoRefMatch) {
            return { tailParsed: true, fingerprint: '', annotations: {}, pageGrids: {} };
        }
        const targetObjNum = Number(infoRefMatch[1]);
        const lines = xrefStr.slice(0, trIdx).split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            const sub = /^(\d+)\s+(\d+)$/.exec(line);
            if (!sub) continue;
            const startObj = Number(sub[1]);
            const count = Number(sub[2]);
            for (let k = 0; k < count && i + 1 < lines.length; k++) {
                const row = lines[++i].trim();
                if (startObj + k === targetObjNum) {
                    const rm = /^(\d{10})\s+\d{5}\s+n$/.exec(row);
                    if (rm) infoOffset = Number(rm[1]);
                }
            }
        }
    } else {
        // PDF 1.5+ /Type /XRef stream fast path — handles any /ReaderProAnnos size without tail window limits
        const stmRes = await resolveInfoOffsetFromXRefStream(blob, lastStartXref, size);
        if (!stmRes) return null;
        if (stmRes.noInfo) {
            return { tailParsed: true, fingerprint: '', annotations: {}, pageGrids: {} };
        }
        infoOffset = stmRes.infoOffset;
    }

    if (!(infoOffset > 0 && infoOffset < size)) return null;
    let readLen = Math.min(262144, size - infoOffset);
    let infoStr = bytesToLatin1(new Uint8Array(await blob.slice(infoOffset, infoOffset + readLen).arrayBuffer()));
    let infoDict = extractBalancedDictLatin1(infoStr, 0);
    let step = 1048576;
    const maxBytes = 64 * 1024 * 1024;
    while (!infoDict && infoOffset + readLen < size && readLen < maxBytes) {
        const nextChunk = Math.min(step, size - (infoOffset + readLen), maxBytes - readLen);
        const more = bytesToLatin1(new Uint8Array(await blob.slice(infoOffset + readLen, infoOffset + readLen + nextChunk).arrayBuffer()));
        readLen += nextChunk;
        infoStr += more;
        infoDict = extractBalancedDictLatin1(infoStr, 0);
        step = Math.min(step * 2, 8 * 1024 * 1024);
    }
    if (!infoDict) return null;
    return parseInfoDictLatin1(infoDict.inner);
}

function parseInfoDictLatin1(dictInner) {
    // If an external PDF editor promoted any ReaderPro field to an indirect object (e.g. `42 0 R`),
    // bail out to null so the worker falls back to pdf-lib and dereferences it cleanly instead of returning {}.
    if (/\/ReaderPro(?:Annos|Grids|Fp)\s+\d+\s+\d+\s+R\b/.test(dictInner)) {
        return null;
    }
    const out = { tailParsed: true, fingerprint: '', annotations: {}, pageGrids: {} };
    const fpM = /\/ReaderProFp\s*<([0-9a-fA-F\s]+)>/.exec(dictInner);
    if (fpM) {
        const cleanFp = fpM[1].replace(/\s+/g, '').toLowerCase();
        if (/^[0-9a-f]{32}$/.test(cleanFp)) out.fingerprint = cleanFp;
    }
    const annM = /\/ReaderProAnnos\s*<([0-9a-fA-F\s]*)>/.exec(dictInner);
    if (annM) {
        try {
            out.annotations = decodeHexJson(annM[1]);
        } catch (err) {
            out.annotationError = String(err.message || err);
        }
    }
    const grdM = /\/ReaderProGrids\s*<([0-9a-fA-F\s]*)>/.exec(dictInner);
    if (grdM) {
        try {
            out.pageGrids = decodeHexJson(grdM[1]);
        } catch (_) {}
    }
    return out;
}

async function resolveInputBuffer(data) {
    if (data.file && typeof data.file.arrayBuffer === 'function') {
        return await data.file.arrayBuffer();
    }
    if (data.url) {
        const resp = await fetch(data.url);
        if (data.expectedEtag && resp.headers.get('ETag') && data.expectedEtag !== resp.headers.get('ETag')) {
            throw new Error('文件版本已变动，请重新打开。');
        }
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        return await resp.arrayBuffer();
    }
    throw new Error('未提供可读取的 PDF 数据源');
}

self.onmessage = async event => {
    const msg = event.data || {};
    const reqId = msg.reqId;
    const reply = (payload, transfer) => {
        if (reqId !== undefined) payload.reqId = reqId;
        if (transfer) self.postMessage(payload, transfer);
        else self.postMessage(payload);
    };

    try {
        if (msg.action === 'seedCache') {
            if (msg.entries && typeof msg.entries === 'object') {
                for (const [k, v] of Object.entries(msg.entries)) {
                    rememberFastSig(k, v);
                }
            }
            if (reqId !== undefined) reply({ ok: true });
            return;
        }

        if (msg.action === 'save') {
            ensurePdfLib();
            const buffer = await resolveInputBuffer(msg);
            const pdfDoc = await PDFLib.PDFDocument.load(buffer, { ignoreEncryption: true });
            const { PDFName, PDFHexString } = PDFLib;
            const fp = String(msg.fingerprint || '').trim().toLowerCase();
            const hasValidFp = /^[a-f0-9]{32}$/.test(fp);
            if (!pdfDoc.context.trailerInfo.ID && hasValidFp) {
                pdfDoc.context.trailerInfo.ID = pdfDoc.context.obj([
                    PDFHexString.of(fp), PDFHexString.of(fp)
                ]);
            }
            const infoDict = pdfDoc.getInfoDict();
            infoDict.set(PDFName.of('ReaderProAnnos'), PDFHexString.of(encodeUtf8ToHex(msg.annotations || '{}')));
            const pageGrids = msg.pageGrids || '{}';
            if (pageGrids && pageGrids !== '{}') {
                infoDict.set(PDFName.of('ReaderProGrids'), PDFHexString.of(encodeUtf8ToHex(pageGrids)));
            } else {
                infoDict.delete(PDFName.of('ReaderProGrids'));
            }
            if (hasValidFp) {
                infoDict.set(PDFName.of('ReaderProFp'), PDFHexString.of(fp));
            }
            const pdfBytes = await pdfDoc.save();
            reply({ pdfBytes }, [pdfBytes.buffer]);
            return;
        }

        // Read embedded annotations + fingerprint
        const includeIdentity = msg.includeIdentity !== false;
        let fastSig = '';
        if (msg.file && typeof msg.file.slice === 'function') {
            const tailMeta = await tryFastReadFromBlobTail(msg.file);
            if (tailMeta && tailMeta.tailParsed) {
                if (!includeIdentity) {
                    reply({
                        annotations: tailMeta.annotations,
                        pageGrids: tailMeta.pageGrids,
                        fingerprint: '',
                        annotationError: tailMeta.annotationError
                    });
                    return;
                }
                if (tailMeta.fingerprint) {
                    reply({
                        annotations: tailMeta.annotations,
                        pageGrids: tailMeta.pageGrids,
                        fingerprint: tailMeta.fingerprint,
                        annotationError: tailMeta.annotationError
                    });
                    return;
                }
                fastSig = await computeFastBlobSignature(msg.file);
                const cachedFp = fastSig ? fpMemoryCache.get(fastSig) : '';
                if (cachedFp) {
                    reply({
                        annotations: tailMeta.annotations,
                        pageGrids: tailMeta.pageGrids,
                        fingerprint: cachedFp,
                        annotationError: tailMeta.annotationError
                    });
                    return;
                }
            } else if (includeIdentity) {
                fastSig = await computeFastBlobSignature(msg.file);
            }
        }

        ensurePdfLib();
        const buffer = await resolveInputBuffer(msg);
        const doc = await PDFLib.PDFDocument.load(buffer, { ignoreEncryption: true });
        const info = doc.getInfoDict();
        const readInfoEntryText = (keyName) => {
            let entry = info.get(PDFLib.PDFName.of(keyName));
            if (entry && typeof doc.context?.lookup === 'function') entry = doc.context.lookup(entry);
            if (!entry) return null;
            if (entry instanceof PDFLib.PDFHexString || (typeof entry.value === 'string' && /^[0-9a-fA-F\s]*$/.test(entry.value) && !(entry instanceof PDFLib.PDFString))) {
                return { kind: 'hex', value: entry.value };
            }
            if (typeof entry.asBytes === 'function') return { kind: 'bytes', value: entry.asBytes() };
            if (typeof entry.value === 'string') return { kind: 'hex', value: entry.value };
            return null;
        };
        const fpEntry = readInfoEntryText('ReaderProFp');
        const fpVal = fpEntry?.kind === 'hex'
            ? fpEntry.value.replace(/\s+/g, '')
            : (fpEntry?.kind === 'bytes' ? new TextDecoder().decode(fpEntry.value).trim() : '');
        let fingerprint = '';
        if (includeIdentity) {
            if (fpVal && /^[a-f0-9]{32}$/i.test(fpVal)) {
                fingerprint = fpVal.toLowerCase();
            } else {
                fingerprint = await readerDocumentFingerprint(doc);
            }
            if (fastSig && fingerprint) {
                rememberFastSig(fastSig, fingerprint);
            }
        }

        const annoEntry = readInfoEntryText('ReaderProAnnos');
        let annotations = {};
        let annotationError;
        try {
            if (annoEntry?.kind === 'hex' && annoEntry.value) {
                annotations = decodeHexJson(annoEntry.value);
            } else if (annoEntry?.kind === 'bytes' && annoEntry.value.length) {
                annotations = JSON.parse(new TextDecoder().decode(annoEntry.value));
            }
        } catch (error) {
            annotationError = String(error.message || error);
        }
        const gridEntry = readInfoEntryText('ReaderProGrids');
        let pageGrids = {};
        try {
            if (gridEntry?.kind === 'hex' && gridEntry.value) {
                pageGrids = decodeHexJson(gridEntry.value);
            } else if (gridEntry?.kind === 'bytes' && gridEntry.value.length) {
                pageGrids = JSON.parse(new TextDecoder().decode(gridEntry.value));
            }
        } catch (_) {}

        reply({
            annotations,
            pageGrids,
            fingerprint,
            annotationError,
            cacheEntry: (fastSig && fingerprint) ? { sig: fastSig, fp: fingerprint } : null
        });
    } catch (error) {
        reply({ error: String(error.message || error) });
    }
};
