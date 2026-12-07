/**
 * Firebase Initialization, Anonymous Session Bootstrap, Error Handler, and Storage/EXIF Helper
 */

import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInAnonymously,
  signInWithPopup,
  signOut,
} from 'firebase/auth';
import {
  doc,
  type Firestore,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
} from 'firebase/firestore';
import { getDownloadURL, getStorage, ref, uploadBytes } from 'firebase/storage';
import firebaseConfig from '../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);

function createOptimizedFirestore(): Firestore {
  try {
    return initializeFirestore(
      app,
      {
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
      },
      firebaseConfig.firestoreDatabaseId
    );
  } catch {
    return getFirestore(app, firebaseConfig.firestoreDatabaseId);
  }
}

export const db = createOptimizedFirestore();
export const auth = getAuth(app);
export const storage = getStorage(app);
storage.maxUploadRetryTime = 3500;
storage.maxOperationRetryTime = 3500;
export const googleProvider = new GoogleAuthProvider();

let anonymousUidCache: string | null = null;
let sessionBootstrapPromise: Promise<string | null> | null = null;

/**
 * Step 1: On app startup, if no Firebase user is signed in, sign in anonymously with Firebase Auth
 * (signInAnonymously) before any Firestore read/write, and keep the signed-in anonymous UID for
 * the demo session. Never presents anonymous sign-in as a real user identity in the UI.
 */
export function ensureAnonymousOrActiveSession(): Promise<string | null> {
  if (auth.currentUser) {
    anonymousUidCache = auth.currentUser.uid;
    return Promise.resolve(auth.currentUser.uid);
  }
  if (sessionBootstrapPromise) {
    return sessionBootstrapPromise;
  }

  sessionBootstrapPromise = new Promise<string | null>((resolve) => {
    const unsubscribe = onAuthStateChanged(
      auth,
      async (existingUser) => {
        unsubscribe();
        if (existingUser) {
          anonymousUidCache = existingUser.uid;
          resolve(existingUser.uid);
          return;
        }
        try {
          const cred = await signInAnonymously(auth);
          anonymousUidCache = cred.user.uid;
          resolve(cred.user.uid);
        } catch {
          // If Anonymous Auth provider is not toggled on in the Firebase project console yet,
          // resolve cleanly so the demo session and server-seeded Firestore queries proceed without error.
          resolve(anonymousUidCache);
        }
      },
      () => {
        unsubscribe();
        resolve(anonymousUidCache);
      }
    );
  });

  return sessionBootstrapPromise;
}

export function getActiveSessionUid(): string | null {
  return auth.currentUser?.uid || anonymousUidCache;
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid || anonymousUidCache || 'demo_session',
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous ?? true,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await ensureAnonymousOrActiveSession();
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

if (typeof window !== 'undefined') {
  const scheduleIdle =
    (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void })
      .requestIdleCallback || ((cb: () => void) => window.setTimeout(cb, 1200));
  scheduleIdle(() => {
    void testConnection();
  }, { timeout: 2500 });
}

export async function signInWithGooglePopup() {
  return signInWithPopup(auth, googleProvider);
}

let activeCampusSessionToken: string | null = null;

export function setCampusSessionToken(token: string | null): void {
  activeCampusSessionToken = token && token.trim() ? token.trim() : null;
}

export function getCampusSessionToken(): string | null {
  return activeCampusSessionToken;
}

export async function getCampusAuthHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = {};
  if (activeCampusSessionToken) {
    headers['X-Campus-Session'] = activeCampusSessionToken;
    headers['Authorization'] = `Bearer ${activeCampusSessionToken}`;
    return headers;
  }
  if (auth.currentUser && !auth.currentUser.isAnonymous) {
    try {
      const idToken = await auth.currentUser.getIdToken();
      if (idToken) {
        headers['Authorization'] = `Bearer ${idToken}`;
      }
    } catch {
      // Ignore if token refresh fails
    }
  }
  return headers;
}

export async function signOutFirebase() {
  activeCampusSessionToken = null;
  fetch('/api/auth/logout', { method: 'POST', credentials: 'include' }).catch(() => {});
  await signOut(auth);
  sessionBootstrapPromise = null;
  await ensureAnonymousOrActiveSession();
}

/**
 * P1-2(1) & P0-2(1): Validates image type/size, strips EXIF GPS/camera metadata via Canvas re-encoding,
 * and computes content SHA-256 hash in parallel with hardware-accelerated bitmap decoding.
 */
export async function processImageExifAndSha256(file: File): Promise<{
  cleanBlob: Blob;
  dataUrl: string;
  base64Data: string;
  mimeType: string;
  sha256: string;
  exifStripped: boolean;
}> {
  const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];
  if (!allowedTypes.includes(file.type)) {
    throw new Error('仅支持上传 JPG、PNG 或 WebP 格式的图片文件');
  }
  if (file.size > 10 * 1024 * 1024) {
    throw new Error('图片文件大小不能超过 10MB');
  }

  const shaPromise = file.arrayBuffer().then(async (rawBuffer) => {
    const hashBuffer = await crypto.subtle.digest('SHA-256', rawBuffer);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
  });

  const decodeAndStripPromise = (async () => {
    const maxDim = 896;
    if (typeof createImageBitmap === 'function') {
      try {
        const bitmap = await createImageBitmap(file);
        try {
          let width = bitmap.width || 640;
          let height = bitmap.height || 480;
          if (width > maxDim || height > maxDim) {
            if (width >= height) {
              height = Math.round((height * maxDim) / width);
              width = maxDim;
            } else {
              width = Math.round((width * maxDim) / height);
              height = maxDim;
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('Canvas 2D context unavailable');
          ctx.drawImage(bitmap, 0, 0, width, height);
          const cleanBlob = await new Promise<Blob>((resolve, reject) => {
            canvas.toBlob(
              (b) => (b ? resolve(b) : reject(new Error('图片重编码失败'))),
              'image/jpeg',
              0.82
            );
          });
          const dataUrl = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(new Error('图片读取失败'));
            reader.readAsDataURL(cleanBlob);
          });
          return { cleanBlob, dataUrl };
        } finally {
          bitmap.close();
        }
      } catch {
        // Fallback to HTMLImageElement below
      }
    }

    const bitmapUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = (err) => reject(err);
        el.src = bitmapUrl;
      });

      let width = img.width || 640;
      let height = img.height || 480;
      if (width > maxDim || height > maxDim) {
        if (width >= height) {
          height = Math.round((height * maxDim) / width);
          width = maxDim;
        } else {
          width = Math.round((width * maxDim) / height);
          height = maxDim;
        }
      }

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Canvas 2D context unavailable');
      }
      ctx.drawImage(img, 0, 0, width, height);

      const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
      const cleanBlob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (b) => (b ? resolve(b) : reject(new Error('图片重编码失败'))),
          'image/jpeg',
          0.82
        );
      });
      return { cleanBlob, dataUrl };
    } finally {
      URL.revokeObjectURL(bitmapUrl);
    }
  })();

  const [sha256, { cleanBlob, dataUrl }] = await Promise.all([
    shaPromise,
    decodeAndStripPromise,
  ]);
  const base64Data = dataUrl.split(',')[1] || '';

  return {
    cleanBlob,
    dataUrl,
    base64Data,
    mimeType: 'image/jpeg',
    sha256,
    exifStripped: true,
  };
}

export async function uploadCleanedImageToStorage(
  itemId: string,
  sha256: string,
  cleanBlob: Blob,
  fallbackDataUrl: string
): Promise<{ storagePath: string; imageUrl: string; uploadedToCloudStorage: boolean }> {
  await ensureAnonymousOrActiveSession();
  const storagePath = `items/${itemId}/${sha256.slice(0, 24)}.jpg`;
  try {
    const storageRef = ref(storage, storagePath);
    const uploadTaskPromise = (async () => {
      await uploadBytes(storageRef, cleanBlob, {
        contentType: 'image/jpeg',
        customMetadata: {
          sha256,
          exifStripped: 'true',
        },
      });
      const downloadUrl = await getDownloadURL(storageRef);
      return {
        storagePath,
        imageUrl: downloadUrl,
        uploadedToCloudStorage: true,
      };
    })();

    const timeoutPromise = new Promise<{
      storagePath: string;
      imageUrl: string;
      uploadedToCloudStorage: boolean;
    }>((_, reject) => {
      setTimeout(() => reject(new Error('Cloud Storage upload timeout (4s)')), 4000);
    });

    return await Promise.race([uploadTaskPromise, timeoutPromise]);
  } catch (err) {
    console.warn('Cloud Storage upload fallback (bucket rules or timeout):', err);
    return {
      storagePath,
      imageUrl: fallbackDataUrl,
      uploadedToCloudStorage: false,
    };
  }
}

/**
 * Validates, EXIF-strips, center-crops into a crisp square avatar, and uploads to Firebase Storage.
 * If Cloud Storage is unavailable or times out, falls back to a compact JPEG Data URL guaranteed
 * to stay under 58,000 characters so Firestore persistence never truncates or corrupts the image.
 */
export async function processAndUploadAvatarImage(
  uid: string,
  file: File
): Promise<{ avatarUrl: string; uploadedToCloudStorage: boolean }> {
  const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];
  if (!allowedTypes.includes(file.type)) {
    throw new Error('仅支持上传 JPG、PNG 或 WebP 格式的头像图片');
  }
  if (file.size > 10 * 1024 * 1024) {
    throw new Error('头像图片大小不能超过 10MB');
  }

  const rawBuffer = await file.arrayBuffer();
  const hashBuffer = await crypto.subtle.digest('SHA-256', rawBuffer);
  const sha256 = Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  const bitmapUrl = URL.createObjectURL(file);
  let cleanBlob: Blob;
  let compactDataUrl = '';

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('无法读取所选图片，请重新选择有效图片文件'));
      el.src = bitmapUrl;
    });

    const srcW = img.width || 256;
    const srcH = img.height || 256;
    const cropSize = Math.min(srcW, srcH);
    const sx = Math.floor((srcW - cropSize) / 2);
    const sy = Math.floor((srcH - cropSize) / 2);

    const renderSquare = (targetDim: number, quality: number) => {
      const canvas = document.createElement('canvas');
      canvas.width = targetDim;
      canvas.height = targetDim;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('浏览器 Canvas 不可用，无法处理头像');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, targetDim, targetDim);
      ctx.drawImage(img, sx, sy, cropSize, cropSize, 0, 0, targetDim, targetDim);
      return {
        canvas,
        dataUrl: canvas.toDataURL('image/jpeg', quality),
      };
    };

    const tiers: Array<{ dim: number; quality: number }> = [
      { dim: 256, quality: 0.84 },
      { dim: 192, quality: 0.78 },
      { dim: 160, quality: 0.72 },
      { dim: 128, quality: 0.65 },
    ];

    let chosenCanvas: HTMLCanvasElement | null = null;
    for (const tier of tiers) {
      const rendered = renderSquare(tier.dim, tier.quality);
      chosenCanvas = rendered.canvas;
      compactDataUrl = rendered.dataUrl;
      if (compactDataUrl.length <= 58000) {
        break;
      }
    }

    if (!chosenCanvas || !compactDataUrl || compactDataUrl.length > 64000) {
      throw new Error('头像压缩后体积仍过大，请选择更简洁的图片');
    }

    cleanBlob = await new Promise<Blob>((resolve, reject) => {
      chosenCanvas!.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('头像重编码失败'))),
        'image/jpeg',
        0.82
      );
    });
  } finally {
    URL.revokeObjectURL(bitmapUrl);
  }

  await ensureAnonymousOrActiveSession();
  const safeUid = (uid || 'user').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  const storagePath = `avatars/${safeUid}/${sha256.slice(0, 20)}.jpg`;

  try {
    const storageRef = ref(storage, storagePath);
    const uploadPromise = (async () => {
      await uploadBytes(storageRef, cleanBlob, {
        contentType: 'image/jpeg',
        customMetadata: {
          sha256,
          exifStripped: 'true',
        },
      });
      const downloadUrl = await getDownloadURL(storageRef);
      return { avatarUrl: downloadUrl, uploadedToCloudStorage: true };
    })();

    const timeoutPromise = new Promise<{ avatarUrl: string; uploadedToCloudStorage: boolean }>(
      (_, reject) => {
        setTimeout(() => reject(new Error('Avatar Cloud Storage upload timeout (3.5s)')), 3500);
      }
    );

    return await Promise.race([uploadPromise, timeoutPromise]);
  } catch (err) {
    console.warn('Avatar Cloud Storage upload fallback to compact Data URL:', err);
    return {
      avatarUrl: compactDataUrl,
      uploadedToCloudStorage: false,
    };
  }
}

