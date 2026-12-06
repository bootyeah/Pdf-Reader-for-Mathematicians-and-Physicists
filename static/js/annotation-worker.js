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
        if (c === 0x3c && pos + 1 < n && str.charCodeAt(pos + 1) === 0x3c) {
            depth++; pos += 2; continue;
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

async function tryFastReadFromBlobTail(blob) {
    if (!blob || typeof blob.slice !== 'function' || blob.size < 32) return null;
    const size = blob.size;
    const tailLen = Math.min(size, 131072);
    const tailBuf = await blob.slice(size - tailLen, size).arrayBuffer();
    const tailStr = bytesToLatin1(new Uint8Array(tailBuf));

    const sxRe = /startxref\s+(\d+)\s+%%EOF/g;
    let m, lastStartXref = -1;
    while ((m = sxRe.exec(tailStr)) !== null) {
        lastStartXref = Number(m[1]);
    }
    if (!(lastStartXref >= 0 && lastStartXref < size)) return null;

    // Fast scan when the latest revision is an uncompressed incremental update (%ReaderProIncRev)
    // or classic ASCII xref table with an uncompressed /Info dictionary.
    const incRe = /%ReaderProIncRev\s+(\d+)\s+(\d+)\r?\n/g;
    let incMatch, lastIncPos = -1;
    while ((incMatch = incRe.exec(tailStr)) !== null) {
        lastIncPos = (size - tailLen) + incMatch.index;
    }
    if (lastIncPos >= 0 && lastIncPos < size) {
        const revBuf = await blob.slice(lastIncPos, size).arrayBuffer();
        const revStr = bytesToLatin1(new Uint8Array(revBuf));
        const objMatch = /\d+\s+0\s+obj\b/.exec(revStr);
        if (objMatch) {
            const d = extractBalancedDictLatin1(revStr, objMatch.index);
            if (d) {
                return parseInfoDictLatin1(d.inner);
            }
        }
    }

    // Classic ASCII xref + trailer fast path (unencrypted)
    const xrefSliceLen = Math.min(262144, size - lastStartXref);
    const xrefStr = bytesToLatin1(new Uint8Array(await blob.slice(lastStartXref, lastStartXref + xrefSliceLen).arrayBuffer()));
    if (!/^\s*xref\b/.test(xrefStr)) return null;
    const trIdx = xrefStr.indexOf('trailer');
    if (trIdx < 0) return null;
    const trDict = extractBalancedDictLatin1(xrefStr, trIdx + 7);
    if (!trDict || /\/Encrypt\b/.test(trDict.inner)) return null;
    if (/\/Prev\b/.test(trDict.inner) && !/\/Info\s+\d+\s+\d+\s+R\b/.test(trDict.inner)) return null;

    const infoRefMatch = /\/Info\s+(\d+)\s+(\d+)\s+R\b/.exec(trDict.inner);
    if (!infoRefMatch) {
        // Unencrypted single-table PDF with no /Info dictionary -> guaranteed empty embedded metadata
        return { tailParsed: true, fingerprint: '', annotations: {}, pageGrids: {} };
    }
    const targetObjNum = Number(infoRefMatch[1]);
    const lines = xrefStr.slice(0, trIdx).split(/\r?\n/);
    let infoOffset = -1;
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
    if (!(infoOffset > 0 && infoOffset < size)) return null;
    let readLen = Math.min(262144, size - infoOffset);
    let infoStr = bytesToLatin1(new Uint8Array(await blob.slice(infoOffset, infoOffset + readLen).arrayBuffer()));
    let infoDict = extractBalancedDictLatin1(infoStr, 0);
    while (!infoDict && infoOffset + readLen < size && readLen < 16 * 1024 * 1024) {
        const nextChunk = Math.min(1048576, size - (infoOffset + readLen));
        const more = bytesToLatin1(new Uint8Array(await blob.slice(infoOffset + readLen, infoOffset + readLen + nextChunk).arrayBuffer()));
        readLen += nextChunk;
        infoStr += more;
        infoDict = extractBalancedDictLatin1(infoStr, 0);
    }
    if (!infoDict) return null;
    return parseInfoDictLatin1(infoDict.inner);
}

function parseInfoDictLatin1(dictInner) {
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
        const fpObj = info.get(PDFLib.PDFName.of('ReaderProFp'));
        let fingerprint = '';
        if (includeIdentity) {
            if (fpObj?.value && /^[a-f0-9]{32}$/i.test(fpObj.value)) {
                fingerprint = fpObj.value.toLowerCase();
            } else {
                fingerprint = await readerDocumentFingerprint(doc);
            }
            if (fastSig && fingerprint) {
                rememberFastSig(fastSig, fingerprint);
            }
        }

        const obj = info.get(PDFLib.PDFName.of('ReaderProAnnos'));
        let annotations = {};
        let annotationError;
        try {
            if (obj?.value) {
                annotations = decodeHexJson(obj.value);
            }
        } catch (error) {
            annotationError = String(error.message || error);
        }
        const gridObj = info.get(PDFLib.PDFName.of('ReaderProGrids'));
        let pageGrids = {};
        try {
            if (gridObj?.value) {
                pageGrids = decodeHexJson(gridObj.value);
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
