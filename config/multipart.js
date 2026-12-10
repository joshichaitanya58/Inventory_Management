const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5 MB total
const MAX_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MB per image
const MAX_VERCEL_IMAGE_BYTES = 500 * 1024; // 500 KB per image when stored as base64 in DB
const MAX_PARTS = 25;

const MIME_MAP = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp'
};

function detectImageExtension(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  if (buffer.subarray(0, 6).toString('ascii') === 'GIF87a' || buffer.subarray(0, 6).toString('ascii') === 'GIF89a') return 'gif';
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  return null;
}

function parseMultipartBuffer(buffer, boundary) {
  const fields = {};
  const files = {};
  const delimiter = Buffer.from(`--${boundary}`);
  const headerSep = Buffer.from('\r\n\r\n');

  let pos = buffer.indexOf(delimiter);
  if (pos === -1) return { fields, files };

  let partCount = 0;
  while (pos !== -1) {
    pos += delimiter.length;
    if (buffer[pos] === 0x2d && buffer[pos + 1] === 0x2d) break; // -- closing boundary
    if (buffer[pos] === 0x0d && buffer[pos + 1] === 0x0a) pos += 2;

    const nextPos = buffer.indexOf(delimiter, pos);
    if (nextPos === -1) break;

    if (++partCount > MAX_PARTS) {
      const err = new Error('Too many form parts.');
      err.status = 400;
      throw err;
    }

    // Part ends with \r\n before the next boundary
    let partEnd = nextPos;
    if (partEnd >= 2 && buffer[partEnd - 2] === 0x0d && buffer[partEnd - 1] === 0x0a) {
      partEnd -= 2;
    }

    const headerEnd = buffer.indexOf(headerSep, pos);
    if (headerEnd === -1 || headerEnd >= partEnd) {
      pos = nextPos;
      continue;
    }

    const headersRaw = buffer.subarray(pos, headerEnd).toString('utf8');
    const body = buffer.subarray(headerEnd + 4, partEnd);

    const dispLine = headersRaw.split('\r\n').find(line => /^content-disposition:/i.test(line));
    const nameMatch = dispLine && dispLine.match(/\bname="([^"]+)"/i);
    if (!nameMatch) {
      pos = nextPos;
      continue;
    }
    const fieldName = nameMatch[1];
    const fileMatch = dispLine.match(/\bfilename="([^"]*)"/i);

    if (fileMatch) {
      const originalname = fileMatch[1];
      if (originalname && body.length > 0) {
        const typeLine = headersRaw.split('\r\n').find(line => /^content-type:/i.test(line));
        const mimetype = typeLine ? typeLine.split(':')[1].trim().toLowerCase() : 'application/octet-stream';
        files[fieldName] = { fieldname: fieldName, originalname, mimetype, buffer: body };
      }
    } else {
      fields[fieldName] = body.toString('utf8');
    }

    pos = nextPos;
  }

  return { fields, files };
}

function multipartBusinessUpload(req, res, next) {
  if (req.method !== 'POST' || req.path !== '/manager/business-info') return next();
  const contentType = req.headers['content-type'] || '';
  if (!/^multipart\/form-data/i.test(contentType)) return next();

  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!boundaryMatch) {
    return res.status(400).send('Invalid multipart boundary.');
  }
  const boundary = boundaryMatch[1] || boundaryMatch[2];

  const chunks = [];
  let totalBytes = 0;
  let aborted = false;

  req.on('data', chunk => {
    if (aborted) return;
    totalBytes += chunk.length;
    if (totalBytes > MAX_BODY_BYTES) {
      aborted = true;
      req.pause();
      return res.status(413).send('Uploaded files exceed the 5 MB total limit.');
    }
    chunks.push(chunk);
  });

  req.on('end', () => {
    if (aborted) return;
    try {
      const { fields, files } = parseMultipartBuffer(Buffer.concat(chunks), boundary);
      req.body = Object.assign({}, req.body, fields);
      req.files = files;
      next();
    } catch (error) {
      next(error);
    }
  });

  req.on('error', next);
}

function saveUploadedImage(file, uploadDir, options = {}) {
  if (!file) return null;
  const inlineDataUri = Boolean(options.inlineDataUri);
  const maxBytes = inlineDataUri ? MAX_VERCEL_IMAGE_BYTES : MAX_IMAGE_BYTES;
  if (file.buffer.length > maxBytes) {
    const err = new Error(`Each image must be ${inlineDataUri ? '500 KB' : '2 MB'} or smaller.`);
    err.status = 400;
    throw err;
  }
  const ext = detectImageExtension(file.buffer);
  if (!ext) {
    const err = new Error('Only valid PNG, JPG, GIF, or WEBP images are allowed.');
    err.status = 400;
    throw err;
  }
  if (inlineDataUri) {
    return `data:${MIME_MAP[ext]};base64,${file.buffer.toString('base64')}`;
  }
  fs.mkdirSync(uploadDir, { recursive: true });
  const filename = `${crypto.randomUUID()}.${ext}`;
  fs.writeFileSync(path.join(uploadDir, filename), file.buffer);
  return `/uploads/${filename}`;
}

function removeLocalUpload(urlPath, publicDir) {
  if (typeof urlPath !== 'string' || !urlPath.startsWith('/uploads/')) return;
  const filename = path.basename(urlPath);
  const fullPath = path.join(publicDir, 'uploads', filename);
  if (fs.existsSync(fullPath)) {
    fs.unlink(fullPath, () => {});
  }
}

module.exports = {
  detectImageExtension,
  parseMultipartBuffer,
  multipartBusinessUpload,
  saveUploadedImage,
  removeLocalUpload
};
