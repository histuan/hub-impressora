const ALLOWED_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
]);

const ALLOWED_EXTENSIONS = /\.(png|jpe?g|webp)$/i;

export const MAX_AVATAR_UPLOAD_BYTES = 512 * 1024;
const MAX_RAW_INPUT_BYTES = 15 * 1024 * 1024;
const MAX_ORIGINAL_DIMENSION = 2048;
const TARGET_AVATAR_PX = 256;

export interface PreparedAvatar {
  blob: Blob;
  filename: string;
}

function isAllowedFileType(file: File): boolean {
  const mime = file.type.trim().toLowerCase();
  if (mime) {
    return ALLOWED_IMAGE_TYPES.has(mime);
  }
  return ALLOWED_EXTENSIONS.test(file.name.trim());
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("AVATAR_INVALID_FORMAT"));
      }
    };
    reader.onerror = () => reject(new Error("AVATAR_INVALID_FORMAT"));
    reader.readAsDataURL(file);
  });
}

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("AVATAR_INVALID_FORMAT"));
    img.src = dataUrl;
  });
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mime: string,
  quality?: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mime, quality);
  });
}

/**
 * Validates and center-crops a selected image into a crisp 256x256 square
 * using data: URLs (fully compatible with strict `img-src 'self' data:` CSP).
 */
export async function prepareAvatarUpload(file: File): Promise<PreparedAvatar> {
  if (!isAllowedFileType(file)) {
    throw new Error("AVATAR_INVALID_FORMAT");
  }
  if (file.size === 0) {
    throw new Error("AVATAR_INVALID_FORMAT");
  }
  if (file.size > MAX_RAW_INPUT_BYTES) {
    throw new Error("AVATAR_TOO_LARGE");
  }

  const dataUrl = await readAsDataUrl(file);
  const img = await loadImage(dataUrl);
  if (img.naturalWidth < 1 || img.naturalHeight < 1) {
    throw new Error("AVATAR_INVALID_FORMAT");
  }

  const canvas = document.createElement("canvas");
  canvas.width = TARGET_AVATAR_PX;
  canvas.height = TARGET_AVATAR_PX;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return fallbackOriginalFile(file, img.naturalWidth, img.naturalHeight);
  }

  const side = Math.min(img.naturalWidth, img.naturalHeight);
  const sx = Math.floor((img.naturalWidth - side) / 2);
  const sy = Math.floor((img.naturalHeight - side) / 2);
  ctx.drawImage(
    img,
    sx,
    sy,
    side,
    side,
    0,
    0,
    TARGET_AVATAR_PX,
    TARGET_AVATAR_PX,
  );

  const webp = await canvasToBlob(canvas, "image/webp", 0.86);
  if (
    webp &&
    webp.type === "image/webp" &&
    webp.size > 0 &&
    webp.size <= MAX_AVATAR_UPLOAD_BYTES
  ) {
    return { blob: webp, filename: "avatar.webp" };
  }

  // Try PNG before JPEG to preserve transparency without black matte artifacts
  const png = await canvasToBlob(canvas, "image/png");
  if (png && png.size > 0 && png.size <= MAX_AVATAR_UPLOAD_BYTES) {
    return { blob: png, filename: "avatar.png" };
  }

  // Flatten onto opaque light surface only if falling back to JPEG
  ctx.globalCompositeOperation = "destination-over";
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, TARGET_AVATAR_PX, TARGET_AVATAR_PX);
  const jpeg = await canvasToBlob(canvas, "image/jpeg", 0.88);
  if (jpeg && jpeg.size > 0 && jpeg.size <= MAX_AVATAR_UPLOAD_BYTES) {
    return { blob: jpeg, filename: "avatar.jpg" };
  }

  return fallbackOriginalFile(file, img.naturalWidth, img.naturalHeight);
}

function fallbackOriginalFile(
  file: File,
  width: number,
  height: number,
): PreparedAvatar {
  if (file.size > MAX_AVATAR_UPLOAD_BYTES) {
    throw new Error("AVATAR_TOO_LARGE");
  }
  if (width > MAX_ORIGINAL_DIMENSION || height > MAX_ORIGINAL_DIMENSION) {
    throw new Error("AVATAR_DIMENSIONS_TOO_LARGE");
  }
  return {
    blob: file,
    filename: file.name || "avatar.png",
  };
}
