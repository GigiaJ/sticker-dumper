/* ==========================================================================
 * Paradise Sticker Dumper — Zero-Dependency APNG / Animated WebP -> GIF89a
 * Exposes window.ParadiseStickerGif = { isApng, isAnimatedWebp, convertToGif }
 * ========================================================================== */
(function (root) {
  "use strict";

  var PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  var IEND_CHUNK = new Uint8Array([
    0x00, 0x00, 0x00, 0x00,
    0x49, 0x45, 0x4e, 0x44,
    0xae, 0x42, 0x60, 0x82
  ]);

  // Precompute IEEE 802.3 CRC-32 table
  var CRC_TABLE = new Uint32Array(256);
  for (var n = 0; n < 256; n++) {
    var c = n;
    for (var k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    CRC_TABLE[n] = c >>> 0;
  }

  function crc32(bytes, start, len) {
    var crc = 0xffffffff;
    var end = start + len;
    for (var i = start; i < end; i++) {
      crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function readU32BE(b, off) {
    return (
      ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0
    );
  }

  function readU16BE(b, off) {
    return ((b[off] << 8) | b[off + 1]) & 0xffff;
  }

  function writeU32BE(b, off, v) {
    b[off] = (v >>> 24) & 0xff;
    b[off + 1] = (v >>> 16) & 0xff;
    b[off + 2] = (v >>> 8) & 0xff;
    b[off + 3] = v & 0xff;
  }

  function chunkType(b, off) {
    return String.fromCharCode(b[off], b[off + 1], b[off + 2], b[off + 3]);
  }

  function hasPngSig(b) {
    if (!b || b.length < 24) return false;
    for (var i = 0; i < 8; i++) {
      if (b[i] !== PNG_SIG[i]) return false;
    }
    return true;
  }

  function makeChunk(typeStr, dataBytes) {
    var len = dataBytes.length;
    var out = new Uint8Array(12 + len);
    writeU32BE(out, 0, len);
    out[4] = typeStr.charCodeAt(0);
    out[5] = typeStr.charCodeAt(1);
    out[6] = typeStr.charCodeAt(2);
    out[7] = typeStr.charCodeAt(3);
    out.set(dataBytes, 8);
    writeU32BE(out, 8 + len, crc32(out, 4, 4 + len));
    return out;
  }

  function concatArrays(parts) {
    var total = 0;
    for (var i = 0; i < parts.length; i++) total += parts[i].length;
    var out = new Uint8Array(total);
    var off = 0;
    for (var j = 0; j < parts.length; j++) {
      out.set(parts[j], off);
      off += parts[j].length;
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // APNG Chunk Parser
  // -------------------------------------------------------------------------

  function parseApng(bytes) {
    if (!hasPngSig(bytes)) return null;

    var pos = 8;
    var ihdrData = null;
    var width = 0;
    var height = 0;
    var numFrames = 0;
    var numPlays = 0;
    var hasAcTL = false;
    var sharedChunks = [];
    var frames = [];
    var currentFrame = null;

    while (pos + 12 <= bytes.length) {
      var len = readU32BE(bytes, pos);
      if (pos + 12 + len > bytes.length) break;
      var type = chunkType(bytes, pos + 4);
      var dataStart = pos + 8;
      var dataEnd = dataStart + len;

      if (type === "IHDR") {
        ihdrData = bytes.slice(dataStart, dataEnd);
        width = readU32BE(ihdrData, 0);
        height = readU32BE(ihdrData, 4);
      } else if (type === "acTL") {
        hasAcTL = true;
        numFrames = readU32BE(bytes, dataStart);
        numPlays = readU32BE(bytes, dataStart + 4);
      } else if (type === "fcTL") {
        if (currentFrame && currentFrame.dataParts.length > 0) {
          frames.push(currentFrame);
        }
        currentFrame = {
          width: readU32BE(bytes, dataStart + 4),
          height: readU32BE(bytes, dataStart + 8),
          xOffset: readU32BE(bytes, dataStart + 12),
          yOffset: readU32BE(bytes, dataStart + 16),
          delayNum: readU16BE(bytes, dataStart + 20),
          delayDen: readU16BE(bytes, dataStart + 22) || 100,
          disposeOp: bytes[dataStart + 24],
          blendOp: bytes[dataStart + 25],
          dataParts: []
        };
      } else if (type === "IDAT") {
        // Only include IDAT if an fcTL preceded it (otherwise it's a static fallback image)
        if (currentFrame) {
          currentFrame.dataParts.push(bytes.slice(dataStart, dataEnd));
        }
      } else if (type === "fdAT") {
        if (currentFrame && len > 4) {
          currentFrame.dataParts.push(bytes.slice(dataStart + 4, dataEnd));
        }
      } else if (
        type === "PLTE" ||
        type === "tRNS" ||
        type === "gAMA" ||
        type === "cHRM" ||
        type === "sRGB" ||
        type === "iCCP"
      ) {
        sharedChunks.push(bytes.slice(pos, pos + 12 + len));
      } else if (type === "IEND") {
        break;
      }

      pos += 12 + len;
    }

    if (currentFrame && currentFrame.dataParts.length > 0) {
      frames.push(currentFrame);
    }

    if (!hasAcTL || !ihdrData || frames.length <= 1) {
      return null;
    }

    return {
      width: width,
      height: height,
      numFrames: numFrames || frames.length,
      numPlays: numPlays,
      ihdrData: ihdrData,
      sharedChunks: sharedChunks,
      frames: frames
    };
  }

  function buildFramePngBlob(apng, frame) {
    var ihdr = new Uint8Array(apng.ihdrData);
    writeU32BE(ihdr, 0, frame.width);
    writeU32BE(ihdr, 4, frame.height);

    var parts = [new Uint8Array(PNG_SIG), makeChunk("IHDR", ihdr)];
    for (var i = 0; i < apng.sharedChunks.length; i++) {
      parts.push(apng.sharedChunks[i]);
    }
    for (var j = 0; j < frame.dataParts.length; j++) {
      parts.push(makeChunk("IDAT", frame.dataParts[j]));
    }
    parts.push(IEND_CHUNK);
    return new Blob([concatArrays(parts)], { type: "image/png" });
  }

  function decodeBlobToImage(blob) {
    if (typeof createImageBitmap === "function") {
      return createImageBitmap(blob).catch(function () {
        return decodeBlobViaImg(blob);
      });
    }
    return decodeBlobViaImg(blob);
  }

  function decodeBlobViaImg(blob) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(blob);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = function (err) {
        URL.revokeObjectURL(url);
        reject(err || new Error("Image decode failed"));
      };
      img.src = url;
    });
  }

  // -------------------------------------------------------------------------
  // Median-Cut 255-Color Quantizer (Index 255 Reserved for Transparency)
  // -------------------------------------------------------------------------

  function buildMedianCutPalette(rgbaFrames, maxColors) {
    // Build 5-5-5 RGB histogram of all opaque pixels across all frames
    var hist = new Uint32Array(32768);
    var rSum = new Uint32Array(32768);
    var gSum = new Uint32Array(32768);
    var bSum = new Uint32Array(32768);

    for (var f = 0; f < rgbaFrames.length; f++) {
      var data = rgbaFrames[f];
      for (var i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 96) continue;
        var r = data[i];
        var g = data[i + 1];
        var b = data[i + 2];
        var idx = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
        hist[idx]++;
        rSum[idx] += r;
        gSum[idx] += g;
        bSum[idx] += b;
      }
    }

    var entries = [];
    for (var k = 0; k < 32768; k++) {
      var cnt = hist[k];
      if (cnt > 0) {
        entries.push({
          r: Math.round(rSum[k] / cnt),
          g: Math.round(gSum[k] / cnt),
          b: Math.round(bSum[k] / cnt),
          count: cnt
        });
      }
    }

    var palette = new Uint8Array(256 * 3);
    if (entries.length === 0) {
      return { palette: palette, colorCount: 1 };
    }

    if (entries.length <= maxColors) {
      for (var e = 0; e < entries.length; e++) {
        palette[e * 3] = entries[e].r;
        palette[e * 3 + 1] = entries[e].g;
        palette[e * 3 + 2] = entries[e].b;
      }
      return { palette: palette, colorCount: entries.length };
    }

    function makeBox(list) {
      var rMin = 255, rMax = 0, gMin = 255, gMax = 0, bMin = 255, bMax = 0;
      var total = 0;
      for (var i = 0; i < list.length; i++) {
        var c = list[i];
        if (c.r < rMin) rMin = c.r;
        if (c.r > rMax) rMax = c.r;
        if (c.g < gMin) gMin = c.g;
        if (c.g > gMax) gMax = c.g;
        if (c.b < bMin) bMin = c.b;
        if (c.b > bMax) bMax = c.b;
        total += c.count;
      }
      var rRange = rMax - rMin;
      var gRange = gMax - gMin;
      var bRange = bMax - bMin;
      var maxRange = Math.max(rRange, gRange, bRange);
      var channel = rRange >= gRange && rRange >= bRange ? "r" : (gRange >= bRange ? "g" : "b");
      return {
        list: list,
        total: total,
        maxRange: maxRange,
        channel: channel,
        priority: maxRange * Math.sqrt(total)
      };
    }

    var boxes = [makeBox(entries)];
    while (boxes.length < maxColors) {
      var bestIdx = -1;
      var bestScore = -1;
      for (var bi = 0; bi < boxes.length; bi++) {
        if (boxes[bi].list.length > 1 && boxes[bi].maxRange > 0 && boxes[bi].priority > bestScore) {
          bestScore = boxes[bi].priority;
          bestIdx = bi;
        }
      }
      if (bestIdx === -1) break;

      var box = boxes.splice(bestIdx, 1)[0];
      var ch = box.channel;
      box.list.sort(function (a, b) {
        return a[ch] - b[ch];
      });

      var half = box.total / 2;
      var acc = 0;
      var split = 1;
      for (var s = 0; s < box.list.length - 1; s++) {
        acc += box.list[s].count;
        if (acc >= half) {
          split = s + 1;
          break;
        }
      }
      boxes.push(makeBox(box.list.slice(0, split)));
      boxes.push(makeBox(box.list.slice(split)));
    }

    for (var pi = 0; pi < boxes.length; pi++) {
      var bl = boxes[pi].list;
      var rs = 0, gs = 0, bs = 0, tot = 0;
      for (var x = 0; x < bl.length; x++) {
        rs += bl[x].r * bl[x].count;
        gs += bl[x].g * bl[x].count;
        bs += bl[x].b * bl[x].count;
        tot += bl[x].count;
      }
      palette[pi * 3] = Math.round(rs / tot);
      palette[pi * 3 + 1] = Math.round(gs / tot);
      palette[pi * 3 + 2] = Math.round(bs / tot);
    }

    return { palette: palette, colorCount: boxes.length };
  }

  function mapFrameToIndices(rgba, palette, colorCount, lut, lutReady) {
    var pixelCount = rgba.length >>> 2;
    var out = new Uint8Array(pixelCount);

    for (var p = 0, i = 0; p < pixelCount; p++, i += 4) {
      if (rgba[i + 3] < 96) {
        out[p] = 255;
        continue;
      }
      var r = rgba[i];
      var g = rgba[i + 1];
      var b = rgba[i + 2];
      var key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      if (lutReady[key]) {
        out[p] = lut[key];
      } else {
        var best = 0;
        var bestDist = 0x7fffffff;
        for (var ci = 0; ci < colorCount; ci++) {
          var dr = r - palette[ci * 3];
          var dg = g - palette[ci * 3 + 1];
          var db = b - palette[ci * 3 + 2];
          // Weighted perceptual squared distance
          var dist = dr * dr * 2 + dg * dg * 4 + db * db;
          if (dist < bestDist) {
            bestDist = dist;
            best = ci;
            if (dist === 0) break;
          }
        }
        lut[key] = best;
        lutReady[key] = 1;
        out[p] = best;
      }
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Fast GIF89a + Variable-Length LZW Encoder
  // -------------------------------------------------------------------------

  function ByteWriter(initialCap) {
    this.buf = new Uint8Array(initialCap || 65536);
    this.pos = 0;
  }

  ByteWriter.prototype.ensure = function (extra) {
    if (this.pos + extra <= this.buf.length) return;
    var nextCap = this.buf.length * 2;
    while (nextCap < this.pos + extra) nextCap *= 2;
    var next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
  };

  ByteWriter.prototype.u8 = function (v) {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  };

  ByteWriter.prototype.u16 = function (v) {
    this.ensure(2);
    this.buf[this.pos++] = v & 0xff;
    this.buf[this.pos++] = (v >>> 8) & 0xff;
  };

  ByteWriter.prototype.bytes = function (arr) {
    this.ensure(arr.length);
    this.buf.set(arr, this.pos);
    this.pos += arr.length;
  };

  ByteWriter.prototype.ascii = function (str) {
    this.ensure(str.length);
    for (var i = 0; i < str.length; i++) {
      this.buf[this.pos++] = str.charCodeAt(i) & 0xff;
    }
  };

  ByteWriter.prototype.toUint8Array = function () {
    return this.buf.slice(0, this.pos);
  };

  var LZW_HASH_SIZE = 8192;
  var LZW_HASH_MASK = LZW_HASH_SIZE - 1;

  function writeLzwBlock(writer, indices) {
    var minCodeSize = 8;
    var clearCode = 256;
    var eoiCode = 257;

    writer.u8(minCodeSize);

    var keys = new Int32Array(LZW_HASH_SIZE);
    var vals = new Int16Array(LZW_HASH_SIZE);
    keys.fill(-1);

    var nextCode = eoiCode + 1;
    var codeSize = minCodeSize + 1;
    var maxCode = (1 << codeSize) - 1;

    var bitBuf = 0;
    var bitCount = 0;
    var block = new Uint8Array(256);
    var blockPos = 0;

    function flushBlock() {
      if (blockPos > 0) {
        writer.u8(blockPos);
        writer.bytes(block.subarray(0, blockPos));
        blockPos = 0;
      }
    }

    function emit(code) {
      bitBuf |= code << bitCount;
      bitCount += codeSize;
      while (bitCount >= 8) {
        block[blockPos++] = bitBuf & 0xff;
        bitBuf >>>= 8;
        bitCount -= 8;
        if (blockPos === 255) flushBlock();
      }
    }

    emit(clearCode);

    if (indices.length > 0) {
      var prefix = indices[0];
      for (var i = 1; i < indices.length; i++) {
        var k = indices[i];
        var combined = (prefix << 8) | k;
        var slot = ((combined * 2654435761) >>> 19) & LZW_HASH_MASK;
        var found = -1;

        while (true) {
          var existing = keys[slot];
          if (existing === -1) break;
          if (existing === combined) {
            found = vals[slot];
            break;
          }
          slot = (slot + 1) & LZW_HASH_MASK;
        }

        if (found !== -1) {
          prefix = found;
        } else {
          emit(prefix);
          if (nextCode < 4096) {
            keys[slot] = combined;
            vals[slot] = nextCode++;
            if (nextCode > maxCode + 1 && codeSize < 12) {
              codeSize++;
              maxCode = (1 << codeSize) - 1;
            }
          } else {
            emit(clearCode);
            keys.fill(-1);
            nextCode = eoiCode + 1;
            codeSize = minCodeSize + 1;
            maxCode = (1 << codeSize) - 1;
          }
          prefix = k;
        }
      }
      emit(prefix);
    }

    emit(eoiCode);
    if (bitCount > 0) {
      block[blockPos++] = bitBuf & 0xff;
    }
    flushBlock();
    writer.u8(0x00); // Block terminator
  }

  function encodeGif89a(width, height, rgbaFrames, delaysCs, numPlays) {
    var palInfo = buildMedianCutPalette(rgbaFrames, 255);
    var palette = palInfo.palette;
    var colorCount = palInfo.colorCount;
    var lut = new Uint8Array(32768);
    var lutReady = new Uint8Array(32768);

    var writer = new ByteWriter(width * height * 2);

    // Header
    writer.ascii("GIF89a");

    // Logical Screen Descriptor (Global Color Table = 256 colors -> packed 0xF7)
    writer.u16(width);
    writer.u16(height);
    writer.u8(0xf7);
    writer.u8(255); // Background color index = transparent
    writer.u8(0);

    // Global Color Table (256 * 3 bytes)
    writer.bytes(palette);

    // NETSCAPE2.0 Application Extension (looping)
    writer.u8(0x21);
    writer.u8(0xff);
    writer.u8(0x0b);
    writer.ascii("NETSCAPE2.0");
    writer.u8(0x03);
    writer.u8(0x01);
    writer.u16(numPlays & 0xffff);
    writer.u8(0x00);

    // Frames
    for (var f = 0; f < rgbaFrames.length; f++) {
      var indices = mapFrameToIndices(rgbaFrames[f], palette, colorCount, lut, lutReady);
      var delayCs = delaysCs[f] || 6;

      // Graphic Control Extension: disposal=2 (restore to background), transparent=1
      writer.u8(0x21);
      writer.u8(0xf9);
      writer.u8(0x04);
      writer.u8(0x09); // (2 << 2) | 1
      writer.u16(delayCs);
      writer.u8(255); // Transparent color index
      writer.u8(0x00);

      // Image Descriptor
      writer.u8(0x2c);
      writer.u16(0);
      writer.u16(0);
      writer.u16(width);
      writer.u16(height);
      writer.u8(0x00);

      writeLzwBlock(writer, indices);
    }

    // Trailer
    writer.u8(0x3b);
    return writer.toUint8Array();
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  function isApng(arrayBuffer) {
    if (!arrayBuffer) return false;
    var bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
    return !!parseApng(bytes);
  }

  function isAnimatedWebp(bytes) {
    if (!bytes || bytes.length < 24) return false;
    // "RIFF" .... "WEBP"
    if (bytes[0] !== 0x52 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x46) return false;
    if (bytes[8] !== 0x57 || bytes[9] !== 0x45 || bytes[10] !== 0x42 || bytes[11] !== 0x50) return false;
    var pos = 12;
    while (pos + 8 <= bytes.length) {
      var tag = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
      var sz = (bytes[pos + 4] | (bytes[pos + 5] << 8) | (bytes[pos + 6] << 16) | (bytes[pos + 7] << 24)) >>> 0;
      if (tag === "ANIM") return true;
      pos += 8 + sz + (sz & 1);
    }
    return false;
  }

  function convertAnimatedWebpToGif(bytes, opts) {
    var maxDim = opts.maxDim || 240;
    var loopCount = typeof opts.loopCount === "number" ? opts.loopCount : 0;
    var fallbackRes = {
      converted: false,
      buffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      mime: "image/webp",
      ext: "webp",
      size: bytes.byteLength
    };

    if (typeof ImageDecoder !== "function") {
      return Promise.resolve(fallbackRes);
    }

    var decoder;
    try {
      decoder = new ImageDecoder({ data: bytes, type: "image/webp" });
    } catch (_) {
      return Promise.resolve(fallbackRes);
    }

    return decoder.tracks.ready.then(function () {
      var track = decoder.tracks.selectedTrack;
      var frameCount = track && track.frameCount ? track.frameCount : 0;
      if (frameCount <= 1) {
        try { decoder.close(); } catch (_) {}
        return fallbackRes;
      }

      var rgbaFrames = [];
      var delaysCs = [];
      var outW = 0;
      var outH = 0;
      var canvas = null;
      var ctx = null;

      function decodeNext(idx) {
        if (idx >= frameCount) {
          try { decoder.close(); } catch (_) {}
          if (!rgbaFrames.length || !outW || !outH) return fallbackRes;
          var gifBytes = encodeGif89a(outW, outH, rgbaFrames, delaysCs, loopCount);
          return {
            converted: true,
            buffer: gifBytes.buffer,
            mime: "image/gif",
            ext: "gif",
            width: outW,
            height: outH,
            size: gifBytes.byteLength,
            frameCount: rgbaFrames.length
          };
        }

        return decoder.decode({ frameIndex: idx }).then(function (decoded) {
          var vf = decoded.image;
          var srcW = vf.displayWidth || vf.codedWidth || 180;
          var srcH = vf.displayHeight || vf.codedHeight || 180;
          if (!canvas) {
            var scale = Math.min(1, maxDim / Math.max(srcW, srcH));
            outW = Math.max(1, Math.round(srcW * scale));
            outH = Math.max(1, Math.round(srcH * scale));
            canvas = document.createElement("canvas");
            canvas.width = outW;
            canvas.height = outH;
            ctx = canvas.getContext("2d", { willReadFrequently: true });
          }

          ctx.clearRect(0, 0, outW, outH);
          ctx.drawImage(vf, 0, 0, outW, outH);
          var imgData = ctx.getImageData(0, 0, outW, outH);
          rgbaFrames.push(new Uint8Array(imgData.data.buffer.slice(0)));

          // VideoFrame.duration is in microseconds
          var durUs = typeof vf.duration === "number" && vf.duration > 0 ? vf.duration : 80000;
          var cs = Math.max(2, Math.round(durUs / 10000));
          delaysCs.push(cs);

          try { vf.close(); } catch (_) {}
          return decodeNext(idx + 1);
        });
      }

      return decodeNext(0);
    }).catch(function () {
      try { decoder.close(); } catch (_) {}
      return fallbackRes;
    });
  }

  function convertApngToGif(arrayBuffer, opts) {
    opts = opts || {};
    var maxDim = opts.maxDim || 240;
    var bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);

    if (isAnimatedWebp(bytes)) {
      return convertAnimatedWebpToGif(bytes, opts);
    }

    var apng = parseApng(bytes);

    if (!apng) {
      var isWebp = bytes.length >= 12 &&
        bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
      return Promise.resolve({
        converted: false,
        buffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        mime: isWebp ? "image/webp" : "image/png",
        ext: isWebp ? "webp" : "png",
        size: bytes.byteLength
      });
    }

    var srcW = apng.width;
    var srcH = apng.height;
    var scale = Math.min(1, maxDim / Math.max(srcW, srcH));
    var outW = Math.max(1, Math.round(srcW * scale));
    var outH = Math.max(1, Math.round(srcH * scale));

    var compCanvas = document.createElement("canvas");
    compCanvas.width = srcW;
    compCanvas.height = srcH;
    var compCtx = compCanvas.getContext("2d", { willReadFrequently: true });

    var outCanvas = scale < 1 ? document.createElement("canvas") : compCanvas;
    if (scale < 1) {
      outCanvas.width = outW;
      outCanvas.height = outH;
    }
    var outCtx = scale < 1
      ? outCanvas.getContext("2d", { willReadFrequently: true })
      : compCtx;

    var blobs = apng.frames.map(function (fr) {
      return buildFramePngBlob(apng, fr);
    });

    return Promise.all(blobs.map(decodeBlobToImage)).then(function (bitmaps) {
      var rgbaFrames = [];
      var delaysCs = [];

      for (var i = 0; i < apng.frames.length; i++) {
        var fr = apng.frames[i];
        var bmp = bitmaps[i];
        var prevSnapshot = null;

        if (fr.disposeOp === 2) {
          prevSnapshot = compCtx.getImageData(0, 0, srcW, srcH);
        }

        if (fr.blendOp === 0) {
          compCtx.clearRect(fr.xOffset, fr.yOffset, fr.width, fr.height);
        }

        compCtx.drawImage(bmp, fr.xOffset, fr.yOffset, fr.width, fr.height);
        if (typeof bmp.close === "function") {
          try { bmp.close(); } catch (_) {}
        }

        if (scale < 1) {
          outCtx.clearRect(0, 0, outW, outH);
          outCtx.drawImage(compCanvas, 0, 0, outW, outH);
        }

        var imgData = outCtx.getImageData(0, 0, outW, outH);
        rgbaFrames.push(new Uint8Array(imgData.data.buffer.slice(0)));

        var delayMs = (fr.delayNum / (fr.delayDen || 100)) * 1000;
        var cs = Math.max(2, Math.round(delayMs / 10));
        delaysCs.push(cs);

        if (fr.disposeOp === 1) {
          compCtx.clearRect(fr.xOffset, fr.yOffset, fr.width, fr.height);
        } else if (fr.disposeOp === 2 && prevSnapshot) {
          compCtx.putImageData(prevSnapshot, 0, 0);
        }
      }

      var loopCount = typeof opts.loopCount === "number" ? opts.loopCount : 0;
      var gifBytes = encodeGif89a(outW, outH, rgbaFrames, delaysCs, loopCount);
      return {
        converted: true,
        buffer: gifBytes.buffer,
        mime: "image/gif",
        ext: "gif",
        width: outW,
        height: outH,
        size: gifBytes.byteLength,
        frameCount: rgbaFrames.length
      };
    });
  }

  var api = {
    isApng: isApng,
    isAnimatedWebp: isAnimatedWebp,
    convertApngToGif: convertApngToGif,
    convertToGif: convertApngToGif,
    _parseApng: parseApng,
    _encodeGif89a: encodeGif89a
  };
  root.ParadiseStickerGif = api;
  root.ParadiseLineGif = api;
})(typeof window !== "undefined" ? window : globalThis);
