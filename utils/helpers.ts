
// Simple UUID generator
export const generateUUID = (): string => {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    var r = Math.random() * 16 | 0, v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
};

export const generateShortId = (length: number = 8): string => {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  for (let i = 0; i < length; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
};

// Random Username Generator
const ADJECTIVES = ['Happy', 'Cool', 'Swift', 'Calm', 'Brave', 'Quiet', 'Neon', 'Misty', 'Cosmic', 'Wild', 'Silent', 'Jolly'];
const NOUNS = ['Panda', 'Tiger', 'Falcon', 'Ghost', 'Robot', 'Wizard', 'Ninja', 'Fox', 'Wolf', 'Dragon', 'Eagle', 'Bear'];

export const generateRandomUsername = (): string => {
  const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
  const noun = NOUNS[Math.floor(Math.random() * NOUNS.length)];
  const num = Math.floor(Math.random() * 100);
  return `${adj}${noun}${num}`;
};

// Random Pastel Color Generator
export const generateRandomPastelColor = (): string => {
  const hue = Math.floor(Math.random() * 360);
  return `hsl(${hue}, 70%, 80%)`;
};

/**
 * Generates an avatar using DiceBear API based on a seed (username).
 * Uses pixel-art style as requested.
 */
export const generateAvatarFromSeed = (seed: string): { base64: string; color: string } => {
  const color = generateRandomPastelColor();
  // Using the pixel-art style from DiceBear v9
  const avatarUrl = `https://api.dicebear.com/9.x/pixel-art/svg?seed=${encodeURIComponent(seed)}`;
  
  return {
    base64: avatarUrl,
    color: color
  };
};

export async function compressImageFile(file: File, maxDimension = 600, quality = 0.7): Promise<File> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const scale = Math.min(1, maxDimension / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('浏览器无法压缩图片');
    context.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob>((resolve,reject) =>
      canvas.toBlob(value => value ? resolve(value) : reject(new Error('图片编码失败')), 'image/jpeg', quality));
    return new File([blob], (file.name.replace(/\.[^.]+$/, '') || 'image').slice(0,240) + '.jpg',
      {type:'image/jpeg', lastModified:file.lastModified});
  } finally { URL.revokeObjectURL(url); }
}

// Presence avatars are small profile metadata. Chat images use binary file transfer.
export async function compressImage(file: File, maxDimension = 100, quality = 0.6): Promise<string> {
  const image = await compressImageFile(file, maxDimension, quality);
  return new Promise((resolve,reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(image);
  });
}

export const STORAGE_KEY_USER = 'emqx_chat_user';
export const STORAGE_KEY_BROKER = 'emqx_chat_custom_broker';

export const getStoredUser = () => {
  const stored = localStorage.getItem(STORAGE_KEY_USER);
  return stored ? JSON.parse(stored) : null;
};

export const saveUser = (user: any) => {
  localStorage.setItem(STORAGE_KEY_USER, JSON.stringify(user));
};

export const getStoredBroker = () => {
  const stored = localStorage.getItem(STORAGE_KEY_BROKER);
  return stored ? JSON.parse(stored) : null;
};

export const saveBroker = (broker: any) => {
  localStorage.setItem(STORAGE_KEY_BROKER, JSON.stringify(broker));
};

export const deleteBroker = () => {
  localStorage.removeItem(STORAGE_KEY_BROKER);
};
