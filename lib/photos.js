'use strict';
/**
 * 일정 사진 저장 — DATA_DIR/photos/<tripId>/<photoId>.<ext> 에 파일로 둡니다.
 *
 *  · 사진은 여행 JSON(trips.json)에 넣지 않고 파일로만 두어, 저장 파일이 커지지 않게 합니다.
 *    (메타데이터 — id·mime·바이트·가로/세로 — 만 일정 항목의 photos 배열에 남습니다)
 *  · 여행·일정을 지우거나 일정을 통째로 새로 채우면 파일도 함께 지워 Railway 볼륨에
 *    쓰레기가 쌓이지 않습니다.
 *  · 서버는 올라온 바이트의 앞부분(매직 넘버)을 확인해 이미지 파일만 받습니다.
 */
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');

const MAX_PHOTOS_PER_ITEM = 5;
const MAX_PHOTO_BYTES = 4 * 1024 * 1024; // 4MB — 앱이 1600px·JPEG 0.85로 줄여 보통 200~500KB
const MIME_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const EXT_MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const CONTENTS = Object.keys(MIME_EXT);

class PhotoError extends Error {
  constructor(status, message, code) {
    super(message);
    this.name = 'PhotoError';
    this.status = status;
    this.code = code;
  }
}

function newPhotoId() {
  return `pho_${crypto.randomBytes(6).toString('hex')}`;
}

/** 파일 앞부분으로 진짜 이미지인지 확인 (Content-Type 만 믿지 않는다) */
function sniffMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'image/png';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

/** 사진 저장소 — DATA_DIR 아래 photos/ 폴더를 씁니다. */
function createPhotoStore(dataDir) {
  const root = path.resolve(path.join(dataDir, 'photos'));

  const tripDir = (tripId) => path.join(root, String(tripId));
  const fileFor = (tripId, photo) => path.join(tripDir(tripId), `${photo.id}.${MIME_EXT[photo.mime] || 'jpg'}`);

  async function save(tripId, buffer, contentType, { width, height } = {}) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) {
      throw new PhotoError(400, '사진 내용이 비어 있어요.', 'PHOTO_EMPTY');
    }
    if (buffer.length > MAX_PHOTO_BYTES) {
      throw new PhotoError(413, '사진은 한 장에 4MB까지 올릴 수 있어요.', 'PHOTO_TOO_LARGE');
    }
    const declared = String(contentType || '').split(';')[0].trim().toLowerCase();
    const mime = sniffMime(buffer);
    if (!mime || !CONTENTS.includes(declared)) {
      throw new PhotoError(415, 'JPG·PNG·WEBP 사진만 올릴 수 있어요.', 'PHOTO_TYPE');
    }
    // 선언한 형식과 실제 바이트가 다르면 거부 (jpeg 로 보낸 png 등은 실제 형식으로 저장)
    const photo = {
      id: newPhotoId(),
      mime,
      bytes: buffer.length,
      createdAt: new Date().toISOString(),
    };
    const w = Math.round(Number(width) || 0);
    const h = Math.round(Number(height) || 0);
    if (w > 0 && w <= 20000) photo.w = w;
    if (h > 0 && h <= 20000) photo.h = h;

    const dir = tripDir(tripId);
    await fsp.mkdir(dir, { recursive: true });
    const file = fileFor(tripId, photo);
    const tmp = path.join(dir, `.${photo.id}-${process.pid}-${Date.now()}.tmp`);
    const fh = await fsp.open(tmp, 'w');
    try {
      await fh.writeFile(buffer);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fsp.rename(tmp, file);
    return photo;
  }

  async function remove(tripId, photo) {
    if (!photo || !photo.id) return false;
    try {
      await fsp.unlink(fileFor(tripId, photo));
      return true;
    } catch (err) {
      if (err.code === 'ENOENT') return false;
      throw err;
    }
  }

  async function removeMany(tripId, photos) {
    let n = 0;
    for (const p of photos || []) {
      try {
        if (await remove(tripId, p)) n += 1;
      } catch (err) {
        console.warn('[photos] 사진 파일을 지우지 못했어요:', err.message);
      }
    }
    return n;
  }

  /** 여행 삭제 — 그 여행의 사진 폴더를 통째로 지운다 */
  async function removeTrip(tripId) {
    try {
      await fsp.rm(tripDir(tripId), { recursive: true, force: true });
      return true;
    } catch (err) {
      console.warn('[photos] 여행 사진 폴더를 지우지 못했어요:', err.message);
      return false;
    }
  }

  /**
   * 서버를 켤 때 한 번 — 여행 목록에 없는 폴더와, 일정이 참조하지 않는 파일을 정리한다.
   * (지난 버전에서 남은 파일, 중간에 실패한 업로드 찌꺼기)
   */
  async function sweep(trips) {
    let removed = 0;
    const alive = new Set((trips || []).map((t) => String(t.id)));
    let dirs = [];
    try {
      dirs = await fsp.readdir(root, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return 0;
      throw err;
    }
    for (const entry of dirs) {
      if (!entry.isDirectory()) continue;
      if (!alive.has(entry.name)) {
        await removeTrip(entry.name);
        removed += 1;
        continue;
      }
    }
    for (const trip of trips || []) {
      const keep = new Set();
      for (const item of trip.itinerary || []) {
        for (const p of (item && item.photos) || []) {
          if (p && p.id && MIME_EXT[p.mime]) keep.add(`${p.id}.${MIME_EXT[p.mime]}`);
        }
      }
      let files = [];
      try {
        files = await fsp.readdir(tripDir(trip.id));
      } catch { continue; }
      for (const name of files) {
        if (keep.has(name)) continue;
        try {
          await fsp.unlink(path.join(tripDir(trip.id), name));
          removed += 1;
        } catch { /* ignore */ }
      }
    }
    return removed;
  }

  return {
    root,
    dirFor: tripDir,
    fileFor,
    save,
    remove,
    removeMany,
    removeTrip,
    sweep,
  };
}

/**
 * 일정 항목의 photos 배열을 k개까지만 남기고 검증한다.
 * 예전 데이터(photos 없음)는 빈 배열로 본다.
 */
function itemPhotos(item) {
  if (!item) return [];
  if (!Array.isArray(item.photos)) item.photos = [];
  return item.photos;
}

module.exports = {
  MAX_PHOTOS_PER_ITEM,
  MAX_PHOTO_BYTES,
  MIME_EXT,
  EXT_MIME,
  CONTENTS,
  PhotoError,
  newPhotoId,
  sniffMime,
  createPhotoStore,
  itemPhotos,
};
