/**
 * Full-Stack Server Entry Point (Node.js + Express + Vite Middleware)
 *
 * Implements the layered backend architecture (Routes / Services / Models):
 * - Firebase Admin SDK token verification & idempotent 12-item deterministic seed (POST /api/seed)
 * - P0-1 Vision Recognition & Configurable Campus Category Mapping (using GEMINI_MODEL = 'gemini-4-hydrogen')
 * - P0-2 L2-Normalized Image Feature Vector Encoding & SHA-256 Deduplication Support
 * - P1-1 Explainable Match Reasoning (using GEMINI_MODEL = 'gemini-4-hydrogen')
 * - P1-3 Independent Evaluation Benchmark Endpoint
 */

import 'dotenv/config';
import express from 'express';
import http from 'http';
import { createServer as createViteServer } from 'vite';
import fs from 'fs';
import path from 'path';
import nodeCrypto from 'crypto';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { getApps, initializeApp as initializeAdminApp } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { getFirestore as getAdminFirestore } from 'firebase-admin/firestore';
import { initializeApp as initializeClientApp } from 'firebase/app';
import { getAuth as getClientAuth, signInAnonymously } from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  getFirestore as getClientFirestore,
  query,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import firebaseConfig from './src/firebase-applet-config.json' with { type: 'json' };
import {
  type CampusSessionPayload,
  extractVerifiedSessionFromHeaders,
  getSmsConfiguration,
  getSmtpConfiguration,
  hydrateRegisteredAccount,
  issueCampusSessionToken,
  registerCampusAccount,
  type RegisteredAccountRecord,
  sendEmailVerificationCode,
  sendSmsVerificationCode,
  timingSafeStringEqual,
  verifyEmailCodeLogin,
  verifyPasswordLogin,
  verifySmsCodeLogin,
} from './server/authStore.ts';
import {
  ADMIN_WHITELIST_EMAIL,
  type AuditLog,
  type ClaimRecord,
  DEFAULT_MATCHING_CONFIG,
  type DetectedObjectBox,
  EMBEDDING_MODEL_VERSION,
  GEMINI_MODEL,
  type ImageEmbedding,
  type LostFoundItem,
  mapRawClassToCampusCategory,
  type MatchRecord,
  MODEL_TO_CAMPUS_CATEGORY_MAP,
  RECOGNITION_MODEL_VERSION,
  resolveClaimRoleActors,
  type UserProfile,
  type WalletTransaction,
} from './src/types/models.ts';
import { campusRagService } from './server/ragService.ts';
import {
  AgentServiceError,
  getAgentStatusPayload,
  type LiveCampusSnapshot,
  runCampusAgentChat,
} from './server/agentService.ts';
import {
  extractColors,
  extractBrands,
  extractSemanticTokens,
  l2Normalize,
} from './src/services/matchingEngine.ts';
import { runDatasetEvaluation } from './src/services/evaluationRunner.ts';
import {
  buildSeedEmbeddings,
  buildSeedMatches,
  buildSeedTasks,
  SEED_AUDIT_LOGS,
  SEED_CLAIMS,
  SEED_ITEMS,
  SEED_MESSAGES,
  SEED_USERS,
} from './src/data/seedData.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Initialize Firebase Admin SDK
const adminApp =
  getApps().length === 0
    ? initializeAdminApp({
        projectId: process.env.FIREBASE_PROJECT_ID || firebaseConfig.projectId || 'gen-lang-client-0274035340',
      })
    : getApps()[0];

const adminDb = getAdminFirestore(adminApp, firebaseConfig.firestoreDatabaseId);

// Server-side Firebase JS client connected to the exact provisioned database ID
const serverFirebaseApp = initializeClientApp(firebaseConfig, 'server-seed-worker');
const serverClientAuth = getClientAuth(serverFirebaseApp);
const serverClientDb = getClientFirestore(serverFirebaseApp, firebaseConfig.firestoreDatabaseId);

// Track whether Admin SDK Firestore IAM is available so Starter Tier skips failed gRPC retries immediately
let adminFirestoreAvailable: boolean | null = null;

async function ensureServerClientAuth(): Promise<void> {
  if (!serverClientAuth.currentUser) {
    try {
      await signInAnonymously(serverClientAuth);
    } catch {
      // Proceed if anonymous sign-in is already active or handled
    }
  }
}

const CAMPUS_SNAPSHOT_TTL_MS = 15_000;
let cachedCampusSnapshot: { data: LiveCampusSnapshot; expiresAt: number } | null = null;
let campusSnapshotInFlight: Promise<LiveCampusSnapshot> | null = null;

function invalidateCampusSnapshotCache(): void {
  cachedCampusSnapshot = null;
}

async function loadLiveCampusSnapshot(forceRefresh = false): Promise<LiveCampusSnapshot> {
  const now = Date.now();
  if (!forceRefresh && cachedCampusSnapshot && cachedCampusSnapshot.expiresAt > now) {
    return cachedCampusSnapshot.data;
  }
  if (!forceRefresh && campusSnapshotInFlight) {
    return campusSnapshotInFlight;
  }

  campusSnapshotInFlight = (async () => {
    await ensureServerClientAuth();
    const [usersSnap, itemsSnap, embeddingsSnap, matchesSnap, claimsSnap] = await Promise.all([
      getDocs(collection(serverClientDb, 'users')),
      getDocs(collection(serverClientDb, 'items')),
      getDocs(collection(serverClientDb, 'image_embeddings')),
      getDocs(collection(serverClientDb, 'matches')),
      getDocs(collection(serverClientDb, 'claims')),
    ]);
    const snapshot: LiveCampusSnapshot = {
      users: usersSnap.docs.map((d) => ({ uid: d.id, ...(d.data() as object) }) as UserProfile),
      items: itemsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as LostFoundItem),
      embeddings: embeddingsSnap.docs.map(
        (d) => ({ id: d.id, ...(d.data() as object) }) as ImageEmbedding
      ),
      matches: matchesSnap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as MatchRecord),
      claims: claimsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as ClaimRecord),
    };
    cachedCampusSnapshot = {
      data: snapshot,
      expiresAt: Date.now() + CAMPUS_SNAPSHOT_TTL_MS,
    };
    return snapshot;
  })().finally(() => {
    campusSnapshotInFlight = null;
  });

  return campusSnapshotInFlight;
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxEntries = 300): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
  }
  map.set(key, value);
}

// Initialize @google/genai client (Server-Side Only)
// Vision recognition & reasoning strictly use GEMINI_MODEL = 'gemini-4-hydrogen'.
// Image embeddings strictly use EMBEDDING_MODEL_VERSION = 'gemini-embedding-2' via ai.models.embedContent.
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

const taskResultByIdempotencyKey = new Map<string, Record<string, unknown>>();
const visionCacheByContentKey = new Map<string, Record<string, unknown>>();
const matchExplainCache = new Map<string, string>();
const realVectorCacheByShaAndModel = new Map<string, number[]>();

/**
 * Resolves raw image bytes (base64 + mimeType) from:
 * 1) Direct base64 payload in request body
 * 2) Data URL (data:image/...;base64,...)
 * 3) Local public image file on disk (/images/item_*.jpg or /src/assets/images/item_*.jpg)
 * 4) Remote Cloud Storage URL (https://firebasestorage.googleapis.com/... or https://storage.googleapis.com/...)
 */
async function resolveImageBytes(params: {
  base64Image?: string;
  mimeType?: string;
  imageUrl?: string;
}): Promise<{ base64Data: string; mimeType: string }> {
  if (params.base64Image && typeof params.base64Image === 'string' && params.base64Image.length > 32) {
    const cleanB64 = params.base64Image.includes(',')
      ? params.base64Image.split(',')[1]
      : params.base64Image;
    return {
      base64Data: cleanB64,
      mimeType: params.mimeType || 'image/jpeg',
    };
  }

  const imageUrl = (params.imageUrl || '').trim();
  if (!imageUrl) {
    throw new Error('缺少图像数据：未提供 base64Image 或 imageUrl，无法调用真实图像特征编码模型');
  }

  if (imageUrl.startsWith('data:image/')) {
    const [header, b64] = imageUrl.split(',');
    const mimeMatch = header.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64$/);
    if (!b64) {
      throw new Error('无效的 data:image Base64 数据格式');
    }
    return {
      base64Data: b64,
      mimeType: mimeMatch?.[1] || params.mimeType || 'image/jpeg',
    };
  }

  if (imageUrl.startsWith('/images/') || imageUrl.startsWith('/src/assets/images/')) {
    const fileName = path.basename(imageUrl);
    const candidatePaths = [
      path.join(__dirname, 'public', 'images', fileName),
      path.join(__dirname, 'dist', 'images', fileName),
      path.join(__dirname, 'src', 'assets', 'images', fileName),
    ];
    for (const candidate of candidatePaths) {
      if (fs.existsSync(candidate)) {
        const buf = fs.readFileSync(candidate);
        const ext = path.extname(fileName).toLowerCase();
        const detectedMime =
          ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
        return {
          base64Data: buf.toString('base64'),
          mimeType: params.mimeType || detectedMime,
        };
      }
    }
    throw new Error(`本地公开图像文件不存在: ${imageUrl}`);
  }

  if (imageUrl.startsWith('http://') || imageUrl.startsWith('https://')) {
    const resp = await fetch(imageUrl);
    if (!resp.ok) {
      throw new Error(`拉取远程 Cloud Storage 图像失败 (${resp.status}): ${imageUrl}`);
    }
    const contentType = resp.headers.get('content-type') || params.mimeType || 'image/jpeg';
    const arrayBuf = await resp.arrayBuffer();
    const buf = Buffer.from(arrayBuf);
    if (buf.byteLength < 32) {
      throw new Error(`远程图像字节长度异常 (${buf.byteLength} bytes)`);
    }
    return {
      base64Data: buf.toString('base64'),
      mimeType: contentType.split(';')[0].trim() || 'image/jpeg',
    };
  }

  throw new Error(`不支持的图像路径格式: ${imageUrl}`);
}

/**
 * Calls the real multimodal embedding model (gemini-embedding-2) on generativelanguage.googleapis.com
 * via @google/genai ai.models.embedContent with raw image bytes (inlineData), and L2-normalizes
 * the returned 3072-dimensional vector. Never falls back to hash or text pseudo-vectors.
 */
async function encodeRealImageEmbeddingFromBytes(params: {
  sha256?: string;
  base64Data: string;
  mimeType: string;
}): Promise<{
  vector: number[];
  dimension: number;
  modelVersion: string;
  cacheHitInMemory: boolean;
}> {
  const cacheKey = params.sha256 ? `${params.sha256}_${EMBEDDING_MODEL_VERSION}` : '';
  if (cacheKey && realVectorCacheByShaAndModel.has(cacheKey)) {
    const cached = realVectorCacheByShaAndModel.get(cacheKey)!;
    return {
      vector: cached,
      dimension: cached.length,
      modelVersion: EMBEDDING_MODEL_VERSION,
      cacheHitInMemory: true,
    };
  }

  if (!process.env.GEMINI_API_KEY) {
    throw new Error('服务端未配置 GEMINI_API_KEY，无法调用 gemini-embedding-2 图像嵌入接口');
  }

  let lastErr: unknown = null;
  let rawValues: number[] | undefined;

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const embedResp = await ai.models.embedContent({
        model: EMBEDDING_MODEL_VERSION,
        contents: [
          {
            parts: [
              {
                inlineData: {
                  mimeType: params.mimeType || 'image/jpeg',
                  data: params.base64Data,
                },
              },
            ],
          },
        ],
      });
      rawValues = embedResp.embeddings?.[0]?.values;
      if (Array.isArray(rawValues) && rawValues.length > 0) {
        break;
      }
      throw new Error(`模型 ${EMBEDDING_MODEL_VERSION} 未返回有效图像嵌入特征`);
    } catch (err) {
      lastErr = err;
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 600 * attempt));
      }
    }
  }

  if (!Array.isArray(rawValues) || rawValues.length === 0) {
    throw lastErr instanceof Error
      ? lastErr
      : new Error(`模型 ${EMBEDDING_MODEL_VERSION} 未返回有效图像嵌入特征`);
  }

  const normalized = l2Normalize(rawValues);
  if (cacheKey) {
    realVectorCacheByShaAndModel.set(cacheKey, normalized);
  }

  return {
    vector: normalized,
    dimension: normalized.length,
    modelVersion: EMBEDDING_MODEL_VERSION,
    cacheHitInMemory: false,
  };
}

let seedLockPromise: Promise<{
  seeded: boolean;
  mode: string;
  itemCount: number;
  embeddingCount: number;
  embeddingDimension: number;
  embeddingModelVersion: string;
  matchCount: number;
  engine: string;
}> | null = null;

function stripUndefined<T extends Record<string, any>>(obj: T): T {
  const cleaned: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      cleaned[k] = v;
    }
  }
  return cleaned as T;
}

/**
 * Encodes all 6 unique seed images (/images/item_*.jpg) via the real gemini-embedding-2 model
 * so the 12 seeded items and 6 shared image_embeddings documents store genuine 3072D image vectors
 * computed from the exact on-disk file bytes and keyed by their real SHA-256 digest.
 */
async function buildRealVectorsForSeedItems(forceRefresh = false): Promise<Map<string, number[]>> {
  if (forceRefresh) {
    realVectorCacheByShaAndModel.clear();
  }
  const uniqueBySha = new Map<string, string>();
  for (const item of SEED_ITEMS) {
    if (item.imageSha256 && item.imageUrl && !uniqueBySha.has(item.imageSha256)) {
      uniqueBySha.set(item.imageSha256, item.imageUrl);
    }
  }

  const vectorsBySha = new Map<string, number[]>();
  const encodedEntries = await Promise.all(
    Array.from(uniqueBySha.entries()).map(async ([expectedSha256, imageUrl]) => {
      const { base64Data, mimeType } = await resolveImageBytes({ imageUrl });
      const rawBuf = Buffer.from(base64Data, 'base64');
      const computedSha256 = `sha256_${nodeCrypto.createHash('sha256').update(rawBuf).digest('hex')}`;
      const effectiveSha256 = computedSha256 || expectedSha256;
      const encoded = await encodeRealImageEmbeddingFromBytes({
        sha256: effectiveSha256,
        base64Data,
        mimeType,
      });
      return { expectedSha256, effectiveSha256, vector: encoded.vector };
    })
  );

  for (const entry of encodedEntries) {
    vectorsBySha.set(entry.expectedSha256, entry.vector);
    if (entry.effectiveSha256 !== entry.expectedSha256) {
      vectorsBySha.set(entry.effectiveSha256, entry.vector);
    }
  }
  return vectorsBySha;
}

/**
 * Step 2 & Requirement 3: Server-side transactional/idempotent 12-item deterministic seed and reset
 * using REAL 3072D image embeddings from gemini-embedding-2.
 * Automatically invalidates and deletes any old hash-derived or outdated-SHA vectors on reset or version mismatch.
 */
async function executeDeterministicServerSeed(
  mode: 'if_empty' | 'reset',
  actor?: UserProfile
): Promise<{
  seeded: boolean;
  mode: string;
  itemCount: number;
  embeddingCount: number;
  embeddingDimension: number;
  embeddingModelVersion: string;
  matchCount: number;
  engine: string;
}> {
  if (seedLockPromise) {
    return seedLockPromise;
  }

  seedLockPromise = (async () => {
    const collectionsToManage = [
      'items',
      'image_embeddings',
      'recognition_tasks',
      'matches',
      'match_feedback',
      'claims',
      'messages',
      'audit_logs',
    ];

    const expectedSeedEmbeddingIds = new Set(
      SEED_ITEMS.map((item) => item.embeddingId).filter((id): id is string => Boolean(id))
    );
    const LEGACY_RETIRED_USER_UIDS = [
      'demo_student_li',
      'student_chen',
      'student_wang',
      'student_lin',
    ];
    const expectedSeedUserUids = SEED_USERS.map((u) => u.uid);

    // 1. Try firebase-admin first (only if not already proven unavailable on Starter Tier)
    try {
      if (adminFirestoreAvailable === false) {
        throw new Error('SKIP_ADMIN_FIRESTORE_STARTER_TIER');
      }
      const [existingItemsSnap, existingEmbSnap, existingUsersSnap] = await Promise.all([
        adminDb.collection('items').get(),
        adminDb.collection('image_embeddings').get(),
        adminDb.collection('users').get(),
      ]);
      adminFirestoreAvailable = true;
      const allRealEmbeddingsValid =
        existingEmbSnap.size === expectedSeedEmbeddingIds.size &&
        existingEmbSnap.docs.every((d) => {
          const data = d.data();
          return (
            expectedSeedEmbeddingIds.has(d.id) &&
            data.modelVersion === EMBEDDING_MODEL_VERSION &&
            typeof data.dimension === 'number' &&
            data.dimension > 100
          );
        });

      const existingUserDocsById = new Map(existingUsersSnap.docs.map((d) => [d.id, d.data()]));
      const usersRosterMigrated =
        expectedSeedUserUids.every((uid) => existingUserDocsById.has(uid)) &&
        existingUserDocsById.get('admin_shx614519')?.displayName === '苏老师' &&
        existingUserDocsById.get('student_he')?.studentId === '2024900330' &&
        existingUserDocsById.get('student_yang')?.studentId === '2024900348' &&
        existingUserDocsById.get('student_yang')?.email === 'zhuxun6072@gmail.com' &&
        existingUserDocsById.get('student_liu')?.studentId === '2024900341' &&
        existingUserDocsById.get('student_liu')?.email === '3088104142@qq.com' &&
        LEGACY_RETIRED_USER_UIDS.every((uid) => !existingUserDocsById.has(uid));

      const hasLatestScenePhotosAndOwners =
        existingItemsSnap.size === SEED_ITEMS.length &&
        existingItemsSnap.docs.some(
          (d) =>
            d.id === 'demo_found_01' &&
            String(d.data()?.imageUrl || '').includes('found_angle_') &&
            d.data()?.ownerUid === 'student_liu'
        ) &&
        existingItemsSnap.docs.some(
          (d) =>
            d.id === 'demo_lost_04' &&
            d.data()?.imageUrl === '/images/tumbler-lost.jpg'
        ) &&
        existingItemsSnap.docs.some((d) => d.id === 'demo_lost_07') &&
        existingItemsSnap.docs.some((d) => d.id === 'demo_found_08');

      if (
        mode === 'if_empty' &&
        hasLatestScenePhotosAndOwners &&
        allRealEmbeddingsValid &&
        usersRosterMigrated
      ) {
        // Clean any audit residue item (红色雨伞) and ensure SEED_USERS are synced
        for (const d of existingItemsSnap.docs) {
          if (String(d.data()?.title || '').includes('红色雨伞')) {
            await d.ref.delete();
          }
        }
        const userSyncBatch = adminDb.batch();
        for (const u of SEED_USERS) {
          userSyncBatch.set(adminDb.collection('users').doc(u.uid), stripUndefined(u), { merge: true });
        }
        await userSyncBatch.commit();

        const firstDim = existingEmbSnap.docs[0]?.data()?.dimension || 3072;
        return {
          seeded: false,
          mode,
          itemCount: SEED_ITEMS.length,
          embeddingCount: existingEmbSnap.size,
          embeddingDimension: firstDim,
          embeddingModelVersion: EMBEDDING_MODEL_VERSION,
          matchCount: 6,
          engine: 'firebase-admin',
        };
      }

      let realVectorsBySha: Map<string, number[]>;
      if (allRealEmbeddingsValid && mode === 'if_empty') {
        realVectorsBySha = new Map<string, number[]>();
        existingEmbSnap.docs.forEach((d) => {
          const data = d.data();
          if (data.sha256 && Array.isArray(data.vector)) {
            realVectorsBySha.set(data.sha256, data.vector);
          }
        });
      } else {
        realVectorsBySha = await buildRealVectorsForSeedItems(mode === 'reset');
      }
      const seedEmbeddings = buildSeedEmbeddings(realVectorsBySha);
      const seedTasks = buildSeedTasks();
      const seedMatches = buildSeedMatches(seedEmbeddings);

      for (const colName of collectionsToManage) {
        const snap = await adminDb.collection(colName).get();
        if (!snap.empty) {
          const delBatch = adminDb.batch();
          snap.docs.forEach((d) => delBatch.delete(d.ref));
          await delBatch.commit();
        }
      }

      const writeBatchAdmin = adminDb.batch();
      for (const retiredUid of LEGACY_RETIRED_USER_UIDS) {
        if (existingUserDocsById.has(retiredUid)) {
          writeBatchAdmin.delete(adminDb.collection('users').doc(retiredUid));
        }
      }
      for (const u of SEED_USERS) {
        writeBatchAdmin.set(adminDb.collection('users').doc(u.uid), stripUndefined(u));
      }
      for (const item of SEED_ITEMS) {
        writeBatchAdmin.set(adminDb.collection('items').doc(item.id), stripUndefined(item));
      }
      for (const emb of seedEmbeddings) {
        writeBatchAdmin.set(adminDb.collection('image_embeddings').doc(emb.id), stripUndefined(emb));
      }
      for (const t of seedTasks) {
        writeBatchAdmin.set(adminDb.collection('recognition_tasks').doc(t.id), stripUndefined(t));
      }
      for (const m of seedMatches) {
        writeBatchAdmin.set(adminDb.collection('matches').doc(m.id), stripUndefined(m));
      }
      for (const c of SEED_CLAIMS) {
        writeBatchAdmin.set(adminDb.collection('claims').doc(c.id), stripUndefined(c));
      }
      for (const msg of SEED_MESSAGES) {
        writeBatchAdmin.set(adminDb.collection('messages').doc(msg.id), stripUndefined(msg));
      }
      for (const log of SEED_AUDIT_LOGS) {
        writeBatchAdmin.set(adminDb.collection('audit_logs').doc(log.id), stripUndefined(log));
      }
      await writeBatchAdmin.commit();

      return {
        seeded: true,
        mode,
        itemCount: SEED_ITEMS.length,
        embeddingCount: seedEmbeddings.length,
        embeddingDimension: seedEmbeddings[0]?.dimension || 3072,
        embeddingModelVersion: EMBEDDING_MODEL_VERSION,
        matchCount: seedMatches.length,
        engine: 'firebase-admin',
      };
    } catch {
      adminFirestoreAvailable = false;
      // Cross-project container ADC fallback: execute idempotent deterministic batch on serverClientDb
      await ensureServerClientAuth();
      const [existingSnap, existingEmbSnap, existingUsersSnap] = await Promise.all([
        getDocs(collection(serverClientDb, 'items')),
        getDocs(collection(serverClientDb, 'image_embeddings')),
        getDocs(collection(serverClientDb, 'users')),
      ]);

      const allRealEmbeddingsValid =
        existingEmbSnap.size === expectedSeedEmbeddingIds.size &&
        existingEmbSnap.docs.every((d) => {
          const data = d.data();
          return (
            expectedSeedEmbeddingIds.has(d.id) &&
            data.modelVersion === EMBEDDING_MODEL_VERSION &&
            typeof data.dimension === 'number' &&
            data.dimension > 100
          );
        });

      const existingUserDocsById = new Map(existingUsersSnap.docs.map((d) => [d.id, d.data()]));
      const usersRosterMigrated =
        expectedSeedUserUids.every((uid) => existingUserDocsById.has(uid)) &&
        existingUserDocsById.get('admin_shx614519')?.displayName === '苏老师' &&
        existingUserDocsById.get('student_he')?.studentId === '2024900330' &&
        existingUserDocsById.get('student_yang')?.studentId === '2024900348' &&
        existingUserDocsById.get('student_yang')?.email === 'zhuxun6072@gmail.com' &&
        existingUserDocsById.get('student_liu')?.studentId === '2024900341' &&
        existingUserDocsById.get('student_liu')?.email === '3088104142@qq.com' &&
        LEGACY_RETIRED_USER_UIDS.every((uid) => !existingUserDocsById.has(uid));

      const hasLatestScenePhotosAndOwners =
        existingSnap.size === SEED_ITEMS.length &&
        existingSnap.docs.some(
          (d) =>
            d.id === 'demo_found_01' &&
            String(d.data()?.imageUrl || '').includes('found_angle_') &&
            d.data()?.ownerUid === 'student_liu'
        ) &&
        existingSnap.docs.some(
          (d) =>
            d.id === 'demo_lost_04' &&
            d.data()?.imageUrl === '/images/tumbler-lost.jpg'
        ) &&
        existingSnap.docs.some((d) => d.id === 'demo_lost_07') &&
        existingSnap.docs.some((d) => d.id === 'demo_found_08');

      if (
        mode === 'if_empty' &&
        hasLatestScenePhotosAndOwners &&
        allRealEmbeddingsValid &&
        usersRosterMigrated
      ) {
        const cleanupBatch = writeBatch(serverClientDb);
        for (const d of existingSnap.docs) {
          if (String(d.data()?.title || '').includes('红色雨伞')) {
            cleanupBatch.delete(d.ref);
          }
        }
        for (const u of SEED_USERS) {
          cleanupBatch.set(doc(serverClientDb, 'users', u.uid), stripUndefined(u), { merge: true });
        }
        await cleanupBatch.commit();

        const firstDim = existingEmbSnap.docs[0]?.data()?.dimension || 3072;
        return {
          seeded: false,
          mode,
          itemCount: SEED_ITEMS.length,
          embeddingCount: existingEmbSnap.size,
          embeddingDimension: firstDim,
          embeddingModelVersion: EMBEDDING_MODEL_VERSION,
          matchCount: 6,
          engine: 'server-firestore-deterministic',
        };
      }

      let realVectorsBySha: Map<string, number[]>;
      if (allRealEmbeddingsValid && mode === 'if_empty') {
        realVectorsBySha = new Map<string, number[]>();
        existingEmbSnap.docs.forEach((d) => {
          const data = d.data();
          if (data.sha256 && Array.isArray(data.vector)) {
            realVectorsBySha.set(data.sha256, data.vector);
          }
        });
      } else {
        realVectorsBySha = await buildRealVectorsForSeedItems(mode === 'reset');
      }
      const seedEmbeddings = buildSeedEmbeddings(realVectorsBySha);
      const seedTasks = buildSeedTasks();
      const seedMatches = buildSeedMatches(seedEmbeddings);

      // Delete any stale or non-seed documents (including old vec64 docs) across managed collections first
      for (const colName of collectionsToManage) {
        const snap = await getDocs(collection(serverClientDb, colName));
        if (!snap.empty) {
          const delBatch = writeBatch(serverClientDb);
          snap.docs.forEach((d) => delBatch.delete(d.ref));
          await delBatch.commit();
        }
      }

      const batch = writeBatch(serverClientDb);
      for (const retiredUid of LEGACY_RETIRED_USER_UIDS) {
        if (existingUserDocsById.has(retiredUid)) {
          batch.delete(doc(serverClientDb, 'users', retiredUid));
        }
      }
      for (const u of SEED_USERS) {
        batch.set(doc(serverClientDb, 'users', u.uid), stripUndefined(u));
      }
      for (const item of SEED_ITEMS) {
        batch.set(doc(serverClientDb, 'items', item.id), stripUndefined(item));
      }
      for (const emb of seedEmbeddings) {
        batch.set(doc(serverClientDb, 'image_embeddings', emb.id), stripUndefined(emb));
      }
      for (const t of seedTasks) {
        batch.set(doc(serverClientDb, 'recognition_tasks', t.id), stripUndefined(t));
      }
      for (const m of seedMatches) {
        batch.set(doc(serverClientDb, 'matches', m.id), stripUndefined(m));
      }
      for (const c of SEED_CLAIMS) {
        batch.set(doc(serverClientDb, 'claims', c.id), stripUndefined(c));
      }
      for (const msg of SEED_MESSAGES) {
        batch.set(doc(serverClientDb, 'messages', msg.id), stripUndefined(msg));
      }
      for (const log of SEED_AUDIT_LOGS) {
        batch.set(doc(serverClientDb, 'audit_logs', log.id), stripUndefined(log));
      }

      if (actor && mode === 'reset') {
        const resetLogId = 'audit_demo_reset_latest';
        const resetLog: AuditLog = {
          id: resetLogId,
          actorUid: actor.uid || 'admin_shx614519',
          actorName: actor.displayName || '系统管理员',
          actorRole: actor.role || 'admin',
          action: 'DEMO_DATA_RESET',
          targetId: 'items_16_deterministic',
          detail: `执行服务端幂等重置：已恢复恰好 16 条初始物品（8 失物 + 8 拾物，含 6 组配对与 4 件无配对单品）及 ${seedEmbeddings.length} 条真实 ${EMBEDDING_MODEL_VERSION} (${seedEmbeddings[0]?.dimension || 3072}D) SHA-256 图像特征。`,
          createdAt: new Date().toISOString(),
        };
        batch.set(doc(serverClientDb, 'audit_logs', resetLogId), stripUndefined(resetLog));
      }

      await batch.commit();

      return {
        seeded: true,
        mode,
        itemCount: SEED_ITEMS.length,
        embeddingCount: seedEmbeddings.length,
        embeddingDimension: seedEmbeddings[0]?.dimension || 3072,
        embeddingModelVersion: EMBEDDING_MODEL_VERSION,
        matchCount: seedMatches.length,
        engine: 'server-firestore-deterministic',
      };
    }
  })().finally(() => {
    seedLockPromise = null;
  });

  return seedLockPromise;
}

function setCampusSessionCookie(res: express.Response, token: string): void {
  const maxAgeSec = 24 * 60 * 60;
  res.setHeader(
    'Set-Cookie',
    `campus_session=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAgeSec}; HttpOnly; SameSite=None; Secure`
  );
}

function clearCampusSessionCookie(res: express.Response): void {
  res.setHeader(
    'Set-Cookie',
    'campus_session=; Path=/; Max-Age=0; HttpOnly; SameSite=None; Secure'
  );
}

async function verifyAuthHeader(req: express.Request): Promise<{
  uid: string;
  email: string;
  displayName: string;
  role: 'admin' | 'student';
  isAdmin: boolean;
  verified: boolean;
  verifiedByAdminSdk: boolean;
}> {
  // 1. Check HMAC-signed server session token (X-Campus-Session, Authorization: Bearer zxs1..., or campus_session cookie)
  const signedSession: CampusSessionPayload | null = extractVerifiedSessionFromHeaders({
    authorization: req.headers.authorization,
    cookie: req.headers.cookie,
    'x-campus-session': req.headers['x-campus-session'],
  });
  if (signedSession) {
    const isAdmin =
      signedSession.role === 'admin' ||
      signedSession.uid === 'admin_shx614519' ||
      signedSession.email.toLowerCase() === ADMIN_WHITELIST_EMAIL.toLowerCase();
    return {
      uid: signedSession.uid,
      email: signedSession.email,
      displayName: signedSession.displayName,
      role: isAdmin ? 'admin' : 'student',
      isAdmin,
      verified: true,
      verifiedByAdminSdk: false,
    };
  }

  // 2. Check Firebase ID token (for Google OAuth login)
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const idToken = authHeader.slice(7).trim();
    if (idToken && idToken !== 'demo_token' && !idToken.startsWith('zxs1.')) {
      try {
        const decoded = await getAdminAuth(adminApp).verifyIdToken(idToken);
        const email = (decoded.email || '').trim();
        const matchedSeed = SEED_USERS.find(
          (u) => u.email.toLowerCase() === email.toLowerCase()
        );
        const isAdmin =
          email.toLowerCase() === ADMIN_WHITELIST_EMAIL.toLowerCase() ||
          matchedSeed?.role === 'admin';
        return {
          uid: matchedSeed?.uid || decoded.uid,
          email,
          displayName: matchedSeed?.displayName || decoded.name || email.split('@')[0] || '校园用户',
          role: isAdmin ? 'admin' : 'student',
          isAdmin,
          verified: true,
          verifiedByAdminSdk: true,
        };
      } catch (err) {
        console.warn('ID token verification fallback:', err);
      }
    }
  }

  return {
    uid: 'guest_unverified',
    email: '',
    displayName: '访客',
    role: 'student',
    isAdmin: false,
    verified: false,
    verifiedByAdminSdk: false,
  };
}

function getAvailableWalletBalanceOnServer(profile: UserProfile): number {
  return typeof profile.walletBalance === 'number' ? profile.walletBalance : 85;
}

async function applyServerWalletTransaction(
  profile: UserProfile,
  txInput: {
    title: string;
    type: 'income' | 'expense';
    amount: number;
    itemId?: string;
    counterpartyName?: string;
  },
  nowIso: string
): Promise<UserProfile> {
  await ensureServerClientAuth();
  const cleanAmount = Math.max(1, Math.round(Number(txInput.amount) || 0));
  const prevBalance = getAvailableWalletBalanceOnServer(profile);
  if (txInput.type === 'expense' && prevBalance < cleanAmount) {
    throw new Error(`失主钱包当前可用余额（¥${prevBalance}）不足以支付悬赏金（¥${cleanAmount}），请失主核实余额后再核销`);
  }
  const nextBalance =
    txInput.type === 'income'
      ? prevBalance + cleanAmount
      : Math.max(0, prevBalance - cleanAmount);

  const newTx: WalletTransaction = stripUndefined({
    id: `tx_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    title: txInput.title.trim().slice(0, 140),
    type: txInput.type,
    amount: cleanAmount,
    itemId: txInput.itemId,
    counterpartyName: (txInput.counterpartyName || '同学').slice(0, 60),
    createdAt: nowIso,
  });

  const prevList = Array.isArray(profile.walletTransactions)
    ? profile.walletTransactions
    : [];
  const nextList = [newTx, ...prevList].slice(0, 40);

  const updated: UserProfile = {
    ...profile,
    walletBalance: nextBalance,
    walletTransactions: nextList,
    updatedAt: nowIso,
  };

  await updateDoc(doc(serverClientDb, 'users', profile.uid), {
    walletBalance: nextBalance,
    walletTransactions: nextList,
    updatedAt: nowIso,
  });

  return updated;
}

async function startServer() {
  const app = express();

  // Lightweight built-in gzip/brotli compression for JSON & text payloads (>1KB), skipping SSE streams
  app.use((req, res, next) => {
    const acceptEnc = String(req.headers['accept-encoding'] || '');
    if (!acceptEnc || req.path.endsWith('/stream')) {
      return next();
    }
    const supportsBr = /\bbr\b/.test(acceptEnc);
    const supportsGzip = /\bgzip\b/.test(acceptEnc);
    if (!supportsBr && !supportsGzip) {
      return next();
    }

    const origSend = res.send.bind(res);
    res.send = ((body?: any) => {
      const contentType = String(res.getHeader('Content-Type') || '');
      if (
        res.headersSent ||
        res.getHeader('Content-Encoding') ||
        contentType.includes('text/event-stream') ||
        body === undefined ||
        body === null
      ) {
        return origSend(body);
      }

      let rawBuf: Buffer | null = null;
      if (Buffer.isBuffer(body)) {
        if (
          contentType.includes('image/') ||
          contentType.includes('video/') ||
          contentType.includes('audio/')
        ) {
          return origSend(body);
        }
        rawBuf = body;
      } else if (typeof body === 'string') {
        if (Buffer.byteLength(body) < 1024) {
          return origSend(body);
        }
        rawBuf = Buffer.from(body, 'utf-8');
      }

      if (!rawBuf || rawBuf.byteLength < 1024) {
        return origSend(body);
      }

      try {
        res.setHeader('Vary', 'Accept-Encoding');
        const compressed = supportsBr
          ? zlib.brotliCompressSync(rawBuf, {
              params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
            })
          : zlib.gzipSync(rawBuf, { level: 6 });
        res.setHeader('Content-Encoding', supportsBr ? 'br' : 'gzip');
        res.removeHeader('Content-Length');
        return origSend(compressed);
      } catch {
        return origSend(body);
      }
    }) as typeof res.send;

    next();
  });

  app.use(express.json({ limit: '15mb' }));

  // Ensure initial 12-item seed is populated on server startup if database is currently empty
  executeDeterministicServerSeed('if_empty')
    .then(() => invalidateCampusSnapshotCache())
    .catch((err) => {
      console.warn('Initial startup seed check warning:', err);
    });

  // 1. Startup & Model Health Check (P0-1.2)
  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      runtimeModel: GEMINI_MODEL,
      recognitionModelVersion: RECOGNITION_MODEL_VERSION,
      embeddingModelVersion: EMBEDDING_MODEL_VERSION,
      mappingTableSize: Object.keys(MODEL_TO_CAMPUS_CATEGORY_MAP).length,
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
      projectId: process.env.FIREBASE_PROJECT_ID || 'gen-lang-client-0274035340',
    });
  });

  // Best-effort hydration of registered account credentials from Admin Firestore (active on Cloud Run / IAM projects)
  let adminCredentialsHydrated = false;
  async function ensureAdminCredentialsHydrated(): Promise<void> {
    if (adminCredentialsHydrated) return;
    if (adminFirestoreAvailable === false) {
      adminCredentialsHydrated = true;
      return;
    }
    try {
      const snap = await adminDb.collection('auth_credentials').get();
      adminFirestoreAvailable = true;
      for (const d of snap.docs) {
        const data = d.data() as Partial<RegisteredAccountRecord>;
        if (data && data.uid && data.saltHex && data.hashHex && data.user) {
          hydrateRegisteredAccount(data as RegisteredAccountRecord);
        }
      }
      adminCredentialsHydrated = true;
    } catch {
      adminFirestoreAvailable = false;
      adminCredentialsHydrated = true;
    }
  }

  // Helper: fetch latest persisted user profile from Firestore without mutating wallets/state
  async function resolveLivePresetUser(seedUser: UserProfile): Promise<UserProfile> {
    const defaultIsDemo = seedUser.isDemoRole !== false;
    if (adminFirestoreAvailable !== false) {
      try {
        const adminSnap = await adminDb.collection('users').doc(seedUser.uid).get();
        adminFirestoreAvailable = true;
        if (adminSnap.exists) {
          return {
            ...seedUser,
            ...(adminSnap.data() as Partial<UserProfile>),
            isDemoRole: defaultIsDemo,
          };
        }
      } catch {
        adminFirestoreAvailable = false;
      }
    }
    try {
      await ensureServerClientAuth();
      const clientSnap = await getDoc(doc(serverClientDb, 'users', seedUser.uid));
      if (clientSnap.exists()) {
        return {
          ...seedUser,
          ...(clientSnap.data() as Partial<UserProfile>),
          isDemoRole: defaultIsDemo,
        };
      }
    } catch {
      // Fallback to seedUser if Firestore lookup is transiently unavailable
    }
    return { ...seedUser, isDemoRole: defaultIsDemo };
  }

  // Sliding-window rate limit for account registration (max 20 attempts per 10 min per IP)
  const registerWindowByIp = new Map<string, number[]>();

  // 1a. Campus Student Registration (server-side validation + salted scrypt + Firestore persistence)
  app.post('/api/auth/register', async (req, res) => {
    const nowMs = Date.now();
    const clientIp =
      String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown')
        .split(',')[0]
        .trim();
    const recent = (registerWindowByIp.get(clientIp) || []).filter(
      (ts) => nowMs - ts < 10 * 60 * 1000
    );
    if (recent.length >= 20) {
      return res.status(429).json({
        ok: false,
        code: 'RATE_LIMITED',
        error: '注册请求过于频繁，请稍后再试',
      });
    }
    recent.push(nowMs);
    registerWindowByIp.set(clientIp, recent);

    await ensureAdminCredentialsHydrated();

    // Load live Firestore users so uniqueness checks cover every persisted profile
    let liveFirestoreUsers: UserProfile[] = [];
    if (adminFirestoreAvailable !== false) {
      try {
        const adminSnap = await adminDb.collection('users').get();
        adminFirestoreAvailable = true;
        liveFirestoreUsers = adminSnap.docs.map(
          (d) => ({ uid: d.id, ...(d.data() as object) }) as UserProfile
        );
      } catch {
        adminFirestoreAvailable = false;
      }
    }
    if (liveFirestoreUsers.length === 0 && adminFirestoreAvailable === false) {
      try {
        await ensureServerClientAuth();
        const clientSnap = await getDocs(collection(serverClientDb, 'users'));
        liveFirestoreUsers = clientSnap.docs.map(
          (d) => ({ uid: d.id, ...(d.data() as object) }) as UserProfile
        );
      } catch {
        liveFirestoreUsers = [];
      }
    }

    const result = registerCampusAccount(req.body || {}, liveFirestoreUsers);
    if (!result.ok) {
      return res.status(result.status).json({
        ok: false,
        code: result.code,
        error: result.error,
      });
    }

    const userPayload = stripUndefined(result.user);

    // Persist public user profile to Firestore users/{uid}
    let wroteViaAdmin = false;
    if (adminFirestoreAvailable !== false) {
      try {
        await adminDb.collection('users').doc(result.user.uid).set(userPayload, { merge: true });
        adminFirestoreAvailable = true;
        wroteViaAdmin = true;
      } catch {
        adminFirestoreAvailable = false;
      }
    }
    if (!wroteViaAdmin) {
      try {
        await ensureServerClientAuth();
        await setDoc(doc(serverClientDb, 'users', result.user.uid), userPayload, { merge: true });
      } catch (persistErr) {
        console.warn('[Auth Register] Firestore user profile write warning:', persistErr);
      }
    }

    // Best-effort persist salted credential hash to server-only auth_credentials collection when Admin IAM is enabled
    if (adminFirestoreAvailable) {
      try {
        await adminDb
          .collection('auth_credentials')
          .doc(result.credentialRecord.uid)
          .set(stripUndefined(result.credentialRecord), { merge: true });
      } catch {
        // Starter Tier preview uses local salted hash store + memory cache
      }
    }

    invalidateCampusSnapshotCache();
    const sessionToken = issueCampusSessionToken(result.user);
    setCampusSessionCookie(res, sessionToken);
    return res.status(201).json({
      ok: true,
      user: result.user,
      sessionToken,
    });
  });

  // 1b. Round 16: Real Server-Side Account + Password Login (salted scrypt + 5-failure/60s lockout)
  app.post('/api/auth/password-login', async (req, res) => {
    await ensureAdminCredentialsHydrated();
    const { account = '', password = '' } = req.body || {};
    const result = verifyPasswordLogin(String(account), typeof password === 'string' ? password : '');
    if (!result.ok) {
      return res.status(result.status).json({
        ok: false,
        code: result.code,
        error: result.error,
        lockedSecondsRemaining: result.lockedSecondsRemaining,
        failuresRemaining: result.failuresRemaining,
      });
    }
    const liveProfile = await resolveLivePresetUser(result.user);
    const sessionToken = issueCampusSessionToken(liveProfile);
    setCampusSessionCookie(res, sessionToken);
    return res.json({
      ok: true,
      user: liveProfile,
      sessionToken,
    });
  });

  // 1c-0. Round 16: Lightweight SMTP availability status (boolean only, never exposes secret values)
  app.get('/api/auth/email-status', (_req, res) => {
    const smtp = getSmtpConfiguration();
    return res.json({
      ok: true,
      configured: smtp.configured,
      message: smtp.configured ? '' : '邮箱验证码暂未开通（邮件服务未配置）',
    });
  });

  // 1c. Round 16: Request 6-Digit Email Verification Code (real SMTP via nodemailer; honest unconfigured error when secrets absent)
  app.post('/api/auth/email-code', async (req, res) => {
    await ensureAdminCredentialsHydrated();
    const { email = '' } = req.body || {};
    const result = await sendEmailVerificationCode(String(email));
    if (!result.ok) {
      return res.status(result.status).json({
        ok: false,
        configured: result.code !== 'SMTP_NOT_CONFIGURED',
        code: result.code,
        error: result.error,
      });
    }
    return res.json({
      ok: true,
      configured: true,
      message: result.message,
      expiresInSeconds: result.expiresInSeconds,
    });
  });

  // 1d. Round 16: Verify Email + 6-Digit Code & Login
  app.post('/api/auth/email-login', async (req, res) => {
    await ensureAdminCredentialsHydrated();
    const { email = '', code = '' } = req.body || {};
    const result = verifyEmailCodeLogin(String(email), String(code));
    if (!result.ok) {
      return res.status(result.status).json({
        ok: false,
        code: result.code,
        error: result.error,
        attemptsRemaining: result.attemptsRemaining,
      });
    }
    const liveProfile = await resolveLivePresetUser(result.user);
    const sessionToken = issueCampusSessionToken(liveProfile);
    setCampusSessionCookie(res, sessionToken);
    return res.json({
      ok: true,
      user: liveProfile,
      sessionToken,
    });
  });

  // 1e. SMS Verification Code Status & OTP Endpoints (honest unconfigured status when SMS gateway secrets absent)
  app.get('/api/auth/sms-status', (_req, res) => {
    const sms = getSmsConfiguration();
    return res.json({
      ok: true,
      configured: sms.configured,
      message: sms.configured ? '' : '手机短信验证码暂未开通（短信服务未配置）',
    });
  });

  app.post('/api/auth/sms-code', async (req, res) => {
    await ensureAdminCredentialsHydrated();
    const { phone = '' } = req.body || {};
    const result = await sendSmsVerificationCode(String(phone));
    if (!result.ok) {
      return res.status(result.status).json({
        ok: false,
        configured: result.code !== 'SMS_NOT_CONFIGURED',
        code: result.code,
        error: result.error,
      });
    }
    return res.json({
      ok: true,
      configured: true,
      message: result.message,
      expiresInSeconds: result.expiresInSeconds,
    });
  });

  app.post('/api/auth/sms-login', async (req, res) => {
    await ensureAdminCredentialsHydrated();
    const { phone = '', code = '' } = req.body || {};
    const result = verifySmsCodeLogin(String(phone), String(code));
    if (!result.ok) {
      return res.status(result.status).json({
        ok: false,
        code: result.code,
        error: result.error,
        attemptsRemaining: result.attemptsRemaining,
      });
    }
    const liveProfile = await resolveLivePresetUser(result.user);
    const sessionToken = issueCampusSessionToken(liveProfile);
    setCampusSessionCookie(res, sessionToken);
    return res.json({
      ok: true,
      user: liveProfile,
      sessionToken,
    });
  });

  // 1f. Exchange verified Firebase Google ID Token (or inspect active session) for a signed campus session token
  app.post('/api/auth/session', async (req, res) => {
    const authContext = await verifyAuthHeader(req);
    if (!authContext.verified) {
      return res.status(401).json({
        ok: false,
        code: 'UNAUTHENTICATED',
        error: '未检测到有效登录凭证，请重新登录',
      });
    }
    const sessionToken = issueCampusSessionToken({
      uid: authContext.uid,
      email: authContext.email,
      role: authContext.role,
      displayName: authContext.displayName,
    });
    setCampusSessionCookie(res, sessionToken);
    return res.json({
      ok: true,
      sessionToken,
      session: {
        uid: authContext.uid,
        email: authContext.email,
        role: authContext.role,
        displayName: authContext.displayName,
      },
    });
  });

  app.post('/api/auth/logout', (_req, res) => {
    clearCampusSessionCookie(res);
    return res.json({ ok: true });
  });

  // 2. Step 2: Idempotent Server-Side Deterministic Seed & Protected Admin Reset Endpoint
  app.post('/api/seed', async (req, res) => {
    try {
      const requestedMode = req.body?.mode === 'reset' ? 'reset' : 'if_empty';
      const authContext = await verifyAuthHeader(req);
      if (requestedMode === 'reset') {
        if (!authContext.verified || !authContext.isAdmin) {
          return res.status(403).json({
            ok: false,
            code: 'FORBIDDEN_RESET',
            error: '权限不足：仅已登录的服务中心管理员可执行数据重置',
          });
        }
      }
      const actor: UserProfile | undefined =
        requestedMode === 'reset'
          ? {
              ...(SEED_USERS[0] as UserProfile),
              uid: authContext.uid,
              email: authContext.email || ADMIN_WHITELIST_EMAIL,
              displayName: authContext.displayName || '苏老师',
              role: 'admin',
            }
          : undefined;
      const result = await executeDeterministicServerSeed(requestedMode, actor);
      invalidateCampusSnapshotCache();
      return res.json({
        ok: true,
        ...result,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return res.status(500).json({ ok: false, error: message });
    }
  });

  // 2b. Server-Side Handover Code Verification & Dual-Sided Bounty Wallet Settlement
  app.post('/api/claims/verify-handover', async (req, res) => {
    try {
      const authContext = await verifyAuthHeader(req);
      if (!authContext.verified) {
        return res.status(401).json({
          ok: false,
          code: 'UNAUTHENTICATED',
          error: '登录状态已失效，请重新登录后再执行交接核销',
        });
      }

      const { claimId = '', inputCode = '' } = req.body || {};
      const cleanClaimId = String(claimId || '').trim();
      const cleanInputCode = String(inputCode || '').trim();
      if (!cleanClaimId || !cleanInputCode) {
        return res.status(400).json({
          ok: false,
          code: 'INVALID_PARAMS',
          error: '缺少认领单 ID 或 6 位交接核验码',
        });
      }

      await ensureServerClientAuth();
      const claimSnap = await getDoc(doc(serverClientDb, 'claims', cleanClaimId));
      if (!claimSnap.exists()) {
        return res.status(404).json({
          ok: false,
          code: 'CLAIM_NOT_FOUND',
          error: '未找到对应的认领或归还记录',
        });
      }
      const claim = claimSnap.data() as ClaimRecord;
      if (claim.status === 'completed') {
        return res.status(409).json({
          ok: false,
          code: 'ALREADY_COMPLETED',
          error: '该交接单已完成核销，无需重复操作',
        });
      }
      if (claim.status !== 'approved_handover') {
        return res.status(400).json({
          ok: false,
          code: 'INVALID_CLAIM_STATUS',
          error: '该申请尚未确认进入待交接状态，无法核销交接码',
        });
      }

      const itemSnap = await getDoc(doc(serverClientDb, 'items', claim.itemId));
      const targetItem = itemSnap.exists() ? (itemSnap.data() as LostFoundItem) : undefined;
      const { claimType, loserUid, finderUid } = resolveClaimRoleActors(claim, targetItem);

      const canVerify =
        authContext.isAdmin ||
        Boolean(finderUid && authContext.uid === finderUid && authContext.uid !== loserUid);
      if (!canVerify) {
        return res.status(403).json({
          ok: false,
          code: 'FORBIDDEN_VERIFIER',
          error: '权限不足：仅实物持有人（拾主）或服务中心管理员可输入交接码完成核销',
        });
      }

      if (!timingSafeStringEqual(cleanInputCode, String(claim.handoverCode || '').trim())) {
        return res.status(400).json({
          ok: false,
          code: 'INVALID_HANDOVER_CODE',
          error: '输入的 6 位交接核验码不正确，请与失主当面核对后重试',
        });
      }

      const now = new Date().toISOString();

      // 1. Discover paired opposite item & active matches
      let pairedOppositeItem: LostFoundItem | null = null;
      let winningMatch: MatchRecord | null = null;
      const relatedMatchesMap = new Map<string, MatchRecord>();

      if (targetItem) {
        const primaryMatchField = targetItem.type === 'found' ? 'foundItemId' : 'lostItemId';
        const primaryMatchSnap = await getDocs(
          query(collection(serverClientDb, 'matches'), where(primaryMatchField, '==', targetItem.id))
        );
        for (const d of primaryMatchSnap.docs) {
          const m = d.data() as MatchRecord;
          relatedMatchesMap.set(m.id, m);
        }
        if (claim.matchId && !relatedMatchesMap.has(claim.matchId)) {
          const explicitSnap = await getDoc(doc(serverClientDb, 'matches', claim.matchId));
          if (explicitSnap.exists()) {
            const em = explicitSnap.data() as MatchRecord;
            relatedMatchesMap.set(em.id, em);
          }
        }

        const validMatches = Array.from(relatedMatchesMap.values())
          .filter(
            (m) =>
              m.status !== 'excluded' &&
              m.totalScore >= DEFAULT_MATCHING_CONFIG.decisionThreshold
          )
          .sort((a, b) => b.totalScore - a.totalScore);

        const expectedOppositeOwnerUid = targetItem.type === 'found' ? loserUid : finderUid;
        for (const candMatch of validMatches) {
          const oppId =
            targetItem.type === 'found' ? candMatch.lostItemId : candMatch.foundItemId;
          const oppSnap = await getDoc(doc(serverClientDb, 'items', oppId));
          if (!oppSnap.exists()) continue;
          const oppData = oppSnap.data() as LostFoundItem;
          if (oppData.ownerUid === expectedOppositeOwnerUid) {
            pairedOppositeItem = oppData;
            winningMatch = candMatch;
            break;
          }
        }

        if (pairedOppositeItem) {
          const secondaryMatchField =
            pairedOppositeItem.type === 'found' ? 'foundItemId' : 'lostItemId';
          const secondarySnap = await getDocs(
            query(
              collection(serverClientDb, 'matches'),
              where(secondaryMatchField, '==', pairedOppositeItem.id)
            )
          );
          for (const d of secondarySnap.docs) {
            const m = d.data() as MatchRecord;
            relatedMatchesMap.set(m.id, m);
          }
        }
      }

      // 2. Closed-Loop Dual-Sided Bounty Settlement on Server
      const lostItemForBounty =
        targetItem?.type === 'lost' ? targetItem : pairedOppositeItem;
      const realRewardAmount = lostItemForBounty
        ? Math.max(0, Math.round(Number(lostItemForBounty.rewardAmount) || 0))
        : 0;

      if (
        !claim.bountySettled &&
        realRewardAmount > 0 &&
        loserUid &&
        finderUid &&
        loserUid !== finderUid
      ) {
        const [loserSnap, finderSnap] = await Promise.all([
          getDoc(doc(serverClientDb, 'users', loserUid)),
          getDoc(doc(serverClientDb, 'users', finderUid)),
        ]);
        const loserProfile = loserSnap.exists() ? (loserSnap.data() as UserProfile) : null;
        const finderProfile = finderSnap.exists() ? (finderSnap.data() as UserProfile) : null;
        if (!loserProfile) {
          return res.status(400).json({
            ok: false,
            code: 'LOSER_PROFILE_MISSING',
            error: '未找到失主账户资料，无法完成悬赏金扣款核销',
          });
        }
        const loserAvailable = getAvailableWalletBalanceOnServer(loserProfile);
        if (loserAvailable < realRewardAmount) {
          return res.status(400).json({
            ok: false,
            code: 'INSUFFICIENT_BOUNTY_BALANCE',
            error: `失主钱包当前可用余额（¥${loserAvailable}）不足以支付悬赏金（¥${realRewardAmount}），请失主核实余额后再核销`,
          });
        }

        const loserCleanName = loserProfile.displayName.replace(/\s*\(.*?\)/g, '') || '失主同学';
        const finderCleanName =
          finderProfile?.displayName.replace(/\s*\(.*?\)/g, '') || '拾主同学';

        await applyServerWalletTransaction(
          loserProfile,
          {
            title: `归还核销《${lostItemForBounty!.title}》支付悬赏赏金`,
            type: 'expense',
            amount: realRewardAmount,
            itemId: lostItemForBounty!.id,
            counterpartyName: finderCleanName,
          },
          now
        );

        if (finderProfile) {
          await applyServerWalletTransaction(
            finderProfile,
            {
              title: `完成《${(targetItem || lostItemForBounty)!.title}》当面归还领取悬赏赏金`,
              type: 'income',
              amount: realRewardAmount,
              itemId: (targetItem || lostItemForBounty)!.id,
              counterpartyName: loserCleanName,
            },
            now
          );
        }
      }

      // 3. Atomic batch update for completed claim, returned item(s), match status cleanup, and competing claims
      const batch = writeBatch(serverClientDb);
      const updatedClaim: ClaimRecord = {
        ...claim,
        claimType,
        loserUid,
        finderUid,
        status: 'completed',
        bountySettled: true,
        updatedAt: now,
      };
      batch.set(doc(serverClientDb, 'claims', claim.id), stripUndefined(updatedClaim));

      if (targetItem) {
        batch.update(doc(serverClientDb, 'items', targetItem.id), {
          status: 'returned',
          updatedAt: now,
        });
      }
      if (
        pairedOppositeItem &&
        pairedOppositeItem.id !== targetItem?.id &&
        pairedOppositeItem.status !== 'delisted' &&
        pairedOppositeItem.status !== 'returned'
      ) {
        batch.update(doc(serverClientDb, 'items', pairedOppositeItem.id), {
          status: 'returned',
          updatedAt: now,
        });
      }

      for (const m of relatedMatchesMap.values()) {
        if (winningMatch && m.id === winningMatch.id) {
          batch.set(
            doc(serverClientDb, 'matches', m.id),
            stripUndefined({
              ...m,
              status: 'confirmed',
              updatedAt: now,
            })
          );
        } else if (m.status === 'candidate') {
          batch.delete(doc(serverClientDb, 'matches', m.id));
        }
      }

      const affectedItemIds = Array.from(
        new Set([claim.itemId, pairedOppositeItem?.id].filter(Boolean) as string[])
      );
      for (const affId of affectedItemIds) {
        const claimListSnap = await getDocs(
          query(collection(serverClientDb, 'claims'), where('itemId', '==', affId))
        );
        for (const cd of claimListSnap.docs) {
          const cData = cd.data() as ClaimRecord;
          if (
            cData.id !== claim.id &&
            (cData.status === 'pending_review' || cData.status === 'approved_handover')
          ) {
            batch.set(
              doc(serverClientDb, 'claims', cData.id),
              stripUndefined({
                ...cData,
                status: 'rejected',
                reviewedBy: '系统管理员',
                reviewNote: '该物品已完成当面核验归还，其余申请自动关闭。',
                updatedAt: now,
              })
            );
          }
        }
      }

      const auditId = `audit_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const auditEntry: AuditLog = {
        id: auditId,
        actorUid: authContext.uid,
        actorName: authContext.displayName,
        actorRole: authContext.role,
        action: 'HANDOVER_COMPLETE',
        targetId: claim.id,
        detail: `服务端核验 6 位交接码通过，完成物品 [${claim.itemTitle || claim.itemId}] 当面归还核销${pairedOppositeItem ? `，同步完结关联配对帖 [${pairedOppositeItem.title}]` : ''}${realRewardAmount > 0 ? `，悬赏金 ¥${realRewardAmount} 已在服务端双边闭环结算` : ''}。`.slice(0, 950),
        createdAt: now,
      };
      batch.set(doc(serverClientDb, 'audit_logs', auditId), stripUndefined(auditEntry));

      await batch.commit();
      invalidateCampusSnapshotCache();

      return res.json({
        ok: true,
        claim: updatedClaim,
        bountySettledAmount: realRewardAmount,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return res.status(400).json({ ok: false, error: message });
    }
  });

  // Helper for image-specific fallback geometry when gemini-4-carbon is rate-limited/unavailable:
  // Computes per-image bounding box and fallback confidence from the actual image byte payload
  // so two distinct images never collide on a shared constant, and always carries isFallback=true.
  function analyzeImageBytesForFallback(imageBuf: Buffer | null): {
    bbox: [number, number, number, number];
    confidence: number;
  } {
    if (!imageBuf || imageBuf.byteLength < 128) {
      return { bbox: [0, 0, 0, 0], confidence: 0.5 };
    }
    const start = Math.min(512, Math.floor(imageBuf.byteLength * 0.1));
    const end = Math.max(start + 64, imageBuf.byteLength - 64);
    const span = Math.max(16, Math.floor((end - start) / 4));
    const energies = [0, 0, 0, 0];
    for (let q = 0; q < 4; q++) {
      const segStart = start + q * span;
      const segEnd = Math.min(imageBuf.byteLength, segStart + span);
      let acc = 0;
      for (let i = segStart; i < segEnd; i += 7) {
        const diff = Math.abs(imageBuf[i] - imageBuf[Math.max(0, i - 1)]);
        acc = (acc + diff * (q + 3) + imageBuf[i]) % 1000003;
      }
      energies[q] = acc;
    }
    const x1 = 65 + (energies[0] % 185);
    const y1 = 85 + (energies[1] % 185);
    const x2 = 710 + (energies[2] % 220);
    const y2 = 690 + (energies[3] % 220);
    const confPermille =
      725 + ((energies[0] * 11 + energies[1] * 17 + energies[2] * 23 + energies[3] * 31) % 165);
    return {
      bbox: [x1, y1, x2, y2],
      confidence: Number((confPermille / 1000).toFixed(3)),
    };
  }

  // Convert Gemini native spatial box_2d [ymin, xmin, ymax, xmax] (0..1000) to app bbox [x1, y1, x2, y2]
  function normalizeGeminiBox2dToBbox(rawBox: unknown): [number, number, number, number] {
    if (!Array.isArray(rawBox) || rawBox.length !== 4) {
      return [0, 0, 0, 0];
    }
    const nums = rawBox.map((n) => Number(n));
    if (nums.some((n) => !Number.isFinite(n))) {
      return [0, 0, 0, 0];
    }
    const [ymin, xmin, ymax, xmax] = nums;
    const clamp = (v: number) => Math.max(0, Math.min(1000, Math.round(v)));
    const x1 = clamp(Math.min(xmin, xmax));
    const y1 = clamp(Math.min(ymin, ymax));
    const x2 = clamp(Math.max(xmin, xmax));
    const y2 = clamp(Math.max(ymin, ymax));
    if (x2 - x1 < 4 || y2 - y1 < 4) {
      return [0, 0, 0, 0];
    }
    return [x1, y1, x2, y2];
  }

  // 3. P0-1 Cloud Zero-Shot Visual Object Detection & Category Mapping (GEMINI_MODEL = 'gemini-4-hydrogen')
  app.post('/api/tasks/recognize', async (req, res) => {
    const t0 = performance.now();
    const {
      taskId,
      itemId,
      idempotencyKey,
      base64Image,
      mimeType,
      imageUrl,
      title = '',
      description = '',
    } = req.body || {};

    const scopedIdemKey = idempotencyKey
      ? `${idempotencyKey}_${imageUrl || ''}_${title.slice(0, 24)}`
      : '';
    if (scopedIdemKey && taskResultByIdempotencyKey.has(scopedIdemKey)) {
      return res.json({
        ...taskResultByIdempotencyKey.get(scopedIdemKey),
        idempotentReplay: true,
      });
    }

    const authContext = await verifyAuthHeader(req);
    let rawModelClass = 'unknown';
    let primaryLabelZh = '';
    let confidence = 0.0;
    let bbox: [number, number, number, number] = [0, 0, 0, 0];
    let color = '';
    let brand = '';
    let suggestedTitle = '';
    let visualDescription = '';
    let keywords: string[] = [];
    let detectedObjects: DetectedObjectBox[] = [];
    let recognitionSource: 'model' | 'fallback' = 'model';
    let isFallback = false;
    let fallbackReason: string | undefined;
    let resolvedImageBuffer: Buffer | null = null;
    let hasVisualInput = false;
    let contentCacheKey = '';

    try {
      const parts: any[] = [];
      if (
        (base64Image && typeof base64Image === 'string' && base64Image.length > 32) ||
        (imageUrl && typeof imageUrl === 'string' && imageUrl.length > 4)
      ) {
        const resolved = await resolveImageBytes({ base64Image, mimeType, imageUrl });
        resolvedImageBuffer = Buffer.from(resolved.base64Data, 'base64');
        hasVisualInput = true;
        const imgDigest = nodeCrypto
          .createHash('sha256')
          .update(resolvedImageBuffer)
          .digest('hex')
          .slice(0, 32);
        contentCacheKey = `img_${imgDigest}_${String(title || '').trim().slice(0, 32)}_${String(description || '').trim().slice(0, 48)}`;
        parts.push({
          inlineData: {
            mimeType: resolved.mimeType,
            data: resolved.base64Data,
          },
        });
      } else {
        contentCacheKey = `txt_${String(title || '').trim().slice(0, 48)}_${String(description || '').trim().slice(0, 96)}`;
      }

      if (contentCacheKey && visionCacheByContentKey.has(contentCacheKey)) {
        const cachedVision = visionCacheByContentKey.get(contentCacheKey)!;
        const replayPayload = {
          ...cachedVision,
          taskId,
          itemId,
          latencyMs: Math.max(1, Math.round(performance.now() - t0)),
          verifiedByAdminSdk: authContext.verifiedByAdminSdk,
          idempotentReplay: true,
        };
        if (scopedIdemKey) {
          setBoundedMap(taskResultByIdempotencyKey, scopedIdemKey, replayPayload, 300);
        }
        return res.json(replayPayload);
      }

      if (!process.env.GEMINI_API_KEY) {
        throw new Error('服务端未配置 GEMINI_API_KEY');
      }

      parts.push({
        text:
          `You are a campus lost-and-found zero-shot visual object detection and attribute extraction engine.\n` +
          `Detect the primary lost/found object and any secondary notable items in the image (if an image is provided), combined with the user's text context:\n` +
          `Title: ${title}\nDescription: ${description}\n\n` +
          `Return strictly valid JSON with:\n` +
          `- rawModelClass: fine-grained English lowercase class for the primary item (e.g., "laptop", "cell phone", "earbuds", "campus_card", "bank_card", "thermos", "umbrella", "tote_bag", "backpack", "book", "paper_notebook", "keychain", "glasses", "watch", "basketball", "charger", "power_bank", or "unknown").\n` +
          `- labelZh: concise Chinese name of the primary detected object (e.g., "白色无线耳机充电盒", "银色笔记本电脑", "蓝色挂绳校园卡").\n` +
          `- confidence: float in [0.0, 1.0] (3 decimals) for the primary object detection.\n` +
          `- box_2d: 4 integers [ymin, xmin, ymax, xmax] normalized to 0..1000 tightly enclosing the primary object in the image (return [0, 0, 0, 0] only if no image was provided).\n` +
          `- color: primary color in Chinese (e.g., "银色", "黑色", "白色", "蓝色", "绿色", "红色", "黄色", "粉色").\n` +
          `- brand: detected or visible brand name (e.g., "Apple", "Huawei", "Xiaomi", "Thermos", or "").\n` +
          `- suggestedTitle: concise Chinese lost/found item title within 18 characters.\n` +
          `- visualDescription: objective 1-sentence Chinese visual description of distinguishing features (stickers, case, strap, scratches, material) within 80 characters.\n` +
          `- keywords: up to 6 concise Chinese feature keywords.\n` +
          `- detectedObjects: array (max 5 items) of all clearly visible lost/found candidate objects in the photo, sorted by relevance, each with { labelZh, rawModelClass, confidence, box_2d: [ymin, xmin, ymax, xmax], color, brand }.`,
      });

      const response = await ai.models.generateContent({
        model: GEMINI_MODEL,
        contents: { parts },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              rawModelClass: { type: Type.STRING },
              labelZh: { type: Type.STRING },
              confidence: { type: Type.NUMBER },
              box_2d: {
                type: Type.ARRAY,
                items: { type: Type.INTEGER },
              },
              color: { type: Type.STRING },
              brand: { type: Type.STRING },
              suggestedTitle: { type: Type.STRING },
              visualDescription: { type: Type.STRING },
              keywords: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
              detectedObjects: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    labelZh: { type: Type.STRING },
                    rawModelClass: { type: Type.STRING },
                    confidence: { type: Type.NUMBER },
                    box_2d: {
                      type: Type.ARRAY,
                      items: { type: Type.INTEGER },
                    },
                    color: { type: Type.STRING },
                    brand: { type: Type.STRING },
                  },
                  required: ['labelZh', 'rawModelClass', 'confidence', 'box_2d'],
                },
              },
            },
            required: [
              'rawModelClass',
              'labelZh',
              'confidence',
              'box_2d',
              'color',
              'brand',
              'suggestedTitle',
              'visualDescription',
              'keywords',
              'detectedObjects',
            ],
          },
        },
      });

      const parsed = JSON.parse((response.text ?? '{}').trim());
      if (!parsed.rawModelClass || typeof parsed.confidence !== 'number') {
        throw new Error('模型返回 JSON 缺少必需字段 (rawModelClass / confidence)');
      }

      rawModelClass = String(parsed.rawModelClass).trim().toLowerCase();
      primaryLabelZh = String(parsed.labelZh || '').trim();
      confidence = Math.max(0, Math.min(1, Number(parsed.confidence)));
      bbox = hasVisualInput ? normalizeGeminiBox2dToBbox(parsed.box_2d) : [0, 0, 0, 0];
      color = String(parsed.color || '').trim();
      brand = String(parsed.brand || '').trim();
      suggestedTitle = String(parsed.suggestedTitle || primaryLabelZh || '').trim().slice(0, 40);
      visualDescription = String(parsed.visualDescription || '').trim().slice(0, 480);
      keywords = Array.isArray(parsed.keywords)
        ? parsed.keywords.map((k: unknown) => String(k).trim()).filter(Boolean).slice(0, 6)
        : [];

      if (hasVisualInput && Array.isArray(parsed.detectedObjects)) {
        detectedObjects = parsed.detectedObjects
          .slice(0, 5)
          .map((obj: any): DetectedObjectBox | null => {
            const objBbox = normalizeGeminiBox2dToBbox(obj?.box_2d);
            if (objBbox[2] <= objBbox[0] || objBbox[3] <= objBbox[1]) return null;
            const objRaw = String(obj?.rawModelClass || rawModelClass || 'unknown')
              .trim()
              .toLowerCase();
            const objConf = Math.max(
              0,
              Math.min(1, Number(typeof obj?.confidence === 'number' ? obj.confidence : confidence))
            );
            return {
              label: String(obj?.labelZh || primaryLabelZh || objRaw).trim().slice(0, 32),
              rawModelClass: objRaw,
              campusCategory: mapRawClassToCampusCategory(objRaw, objConf, 0.45),
              confidence: Number(objConf.toFixed(3)),
              bbox: objBbox,
              color: obj?.color ? String(obj.color).trim().slice(0, 24) : undefined,
              brand: obj?.brand ? String(obj.brand).trim().slice(0, 32) : undefined,
            };
          })
          .filter((x: DetectedObjectBox | null): x is DetectedObjectBox => Boolean(x));
      }

      if (hasVisualInput && detectedObjects.length === 0 && bbox[2] > bbox[0] && bbox[3] > bbox[1]) {
        detectedObjects = [
          {
            label: primaryLabelZh || suggestedTitle || rawModelClass,
            rawModelClass,
            campusCategory: mapRawClassToCampusCategory(rawModelClass, confidence, 0.45),
            confidence: Number(confidence.toFixed(3)),
            bbox,
            color: color || undefined,
            brand: brand || undefined,
          },
        ];
      } else if (
        hasVisualInput &&
        (bbox[2] <= bbox[0] || bbox[3] <= bbox[1]) &&
        detectedObjects.length > 0
      ) {
        bbox = detectedObjects[0].bbox;
      }

      recognitionSource = 'model';
      isFallback = false;
    } catch (aiErr: any) {
      recognitionSource = 'fallback';
      isFallback = true;
      const errText = aiErr instanceof Error ? aiErr.message : String(aiErr);
      if (errText.includes('429') || errText.includes('RESOURCE_EXHAUSTED') || errText.includes('Quota')) {
        fallbackReason =
          `Fallback 降级原因: ${GEMINI_MODEL} API 返回 HTTP 429 RESOURCE_EXHAUSTED (配额受限)；当前类别/置信度/BBox 由图像字节分析与语义映射降级生成，非模型直接输出`;
      } else {
        fallbackReason = `Fallback 降级原因: ${GEMINI_MODEL} 调用失败 (${errText.slice(0, 120)})；当前结果由图像字节分析与语义映射降级生成，非模型直接输出`;
      }
      console.warn('[/api/tasks/recognize] Explicit fallback activated:', fallbackReason);

      const byteMetrics = analyzeImageBytesForFallback(resolvedImageBuffer);
      bbox = byteMetrics.bbox;
      confidence = byteMetrics.confidence;

      const combinedText = `${title} ${description}`;
      const sortedCandidateKeys = Object.keys(MODEL_TO_CAMPUS_CATEGORY_MAP).sort(
        (a, b) => b.length - a.length
      );
      for (const candidateKey of sortedCandidateKeys) {
        if (combinedText.toLowerCase().includes(candidateKey.toLowerCase())) {
          rawModelClass = candidateKey;
          break;
        }
      }
      color = extractColors(combinedText)[0] || '未知';
      brand = extractBrands(combinedText)[0] || '';
      keywords = extractSemanticTokens({ title, description, color, brand }).slice(0, 6);
      suggestedTitle = title ? String(title).trim().slice(0, 40) : '';
      visualDescription = '';
      if (hasVisualInput && bbox[2] > bbox[0] && bbox[3] > bbox[1]) {
        detectedObjects = [
          {
            label: title ? String(title).trim().slice(0, 20) : '疑似物品主体',
            rawModelClass,
            campusCategory: mapRawClassToCampusCategory(rawModelClass, confidence, 0.45),
            confidence: Number(confidence.toFixed(3)),
            bbox,
            color: color !== '未知' ? color : undefined,
            brand: brand || undefined,
          },
        ];
      }
    }

    const mappedCampusCategory = mapRawClassToCampusCategory(rawModelClass, confidence, 0.45);
    const latencyMs = Math.max(1, Math.round(performance.now() - t0));

    const payload = {
      taskId,
      itemId,
      modelUsed: GEMINI_MODEL,
      modelVersion: isFallback
        ? `${RECOGNITION_MODEL_VERSION} (Fallback)`
        : RECOGNITION_MODEL_VERSION,
      recognitionSource,
      isFallback,
      fallbackReason,
      rawModelClass,
      labelZh: primaryLabelZh || suggestedTitle || rawModelClass,
      mappedCampusCategory,
      confidence: Number(confidence.toFixed(3)),
      bbox,
      detectedObjects,
      color,
      brand,
      suggestedTitle,
      visualDescription,
      keywords,
      latencyMs,
      verifiedByAdminSdk: authContext.verifiedByAdminSdk,
    };

    if (scopedIdemKey) {
      setBoundedMap(taskResultByIdempotencyKey, scopedIdemKey, payload, 300);
    }
    if (contentCacheKey && !isFallback) {
      setBoundedMap(visionCacheByContentKey, contentCacheKey, payload, 300);
    }

    return res.json(payload);
  });

  // 4. P0-2 Real Multimodal Image Embedding Endpoint (gemini-embedding-2 via embedContent, 3072D L2-Normalized Vector)
  app.post('/api/embeddings/encode', async (req, res) => {
    const t0 = performance.now();
    const {
      sha256 = '',
      base64Image,
      mimeType,
      imageUrl,
      title = '',
      description = '',
      categoryHint = '',
      colorHint = '',
    } = req.body || {};

    try {
      const resolved = await resolveImageBytes({ base64Image, mimeType, imageUrl });
      const encoded = await encodeRealImageEmbeddingFromBytes({
        sha256,
        base64Data: resolved.base64Data,
        mimeType: resolved.mimeType,
      });

      const visualSummary = `${categoryHint} ${colorHint} ${title} ${description}`.trim();

      return res.json({
        sha256,
        modelUsed: EMBEDDING_MODEL_VERSION,
        modelVersion: encoded.modelVersion,
        dimension: encoded.dimension,
        vector: encoded.vector,
        cacheHitInMemory: encoded.cacheHitInMemory,
        visualSummary: visualSummary.slice(0, 200),
        latencyMs: Math.round(performance.now() - t0),
      });
    } catch (err: any) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const statusCode =
        typeof err?.status === 'number' && err.status >= 400 && err.status < 600
          ? err.status
          : errMsg.includes('缺少图像数据') || errMsg.includes('不存在')
          ? 400
          : 502;
      console.error('[/api/embeddings/encode] Real image embedding error:', errMsg);
      return res.status(statusCode).json({
        error: `真实图像特征编码失败 (${EMBEDDING_MODEL_VERSION}): ${errMsg}`,
      });
    }
  });

  // 5. Explainable AI Match Reasoning Endpoint (Strictly using GEMINI_MODEL = 'gemini-4-hydrogen')
  app.post('/api/matches/explain', async (req, res) => {
    const { lostItem, foundItem, matchRecord } = req.body || {};
    if (!lostItem || !foundItem) {
      return res.status(400).json({ error: '缺少失物或拾物对比数据' });
    }

    const explainKey = `${lostItem.id || ''}_${foundItem.id || ''}_${matchRecord?.totalScore ?? ''}_${lostItem.updatedAt || ''}_${foundItem.updatedAt || ''}`;
    if (matchExplainCache.has(explainKey)) {
      return res.json({
        modelUsed: GEMINI_MODEL,
        reasoning: matchExplainCache.get(explainKey),
        cached: true,
      });
    }

    try {
      if (!process.env.GEMINI_API_KEY) {
        return res.json({
          modelUsed: GEMINI_MODEL,
          reasoning:
            matchRecord?.explanationSummary ||
            `综合多维规则得分 (${matchRecord?.ruleScore7D || 0}) 与图像特征余弦相似度 (${matchRecord?.imageSimilarity || 0}%) 生成可解释匹配结论。`,
        });
      }

      const response = await ai.models.generateContent({
        model: GEMINI_MODEL,
        contents:
          `作为高校智能失物招领系统的可解释匹配归因引擎，请用简洁专业的中文（不超过120字）分析以下失物与拾物为什么匹配（或存在何种冲突）：\n` +
          `【失物】：${lostItem.title} | 类别:${lostItem.campusCategory} | 颜色:${lostItem.color} | 地点:${lostItem.location} | 时间:${lostItem.eventTime} | 描述:${lostItem.description}\n` +
          `【拾物】：${foundItem.title} | 类别:${foundItem.campusCategory} | 颜色:${foundItem.color} | 地点:${foundItem.location} | 时间:${foundItem.eventTime} | 描述:${foundItem.description}\n` +
          `【系统量化得分】：总分 ${matchRecord?.totalScore}，规则分 ${matchRecord?.ruleScore7D}，图像相似度 ${matchRecord?.imageSimilarity}%，冲突原因：${(matchRecord?.conflictReasons || []).join('；') || '无'}`,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        },
      });

      const reasoningText = (response.text || '').trim();
      if (reasoningText) {
        setBoundedMap(matchExplainCache, explainKey, reasoningText, 300);
      }

      return res.json({
        modelUsed: GEMINI_MODEL,
        reasoning: reasoningText,
      });
    } catch {
      return res.json({
        modelUsed: GEMINI_MODEL,
        reasoning:
          matchRecord?.explanationSummary ||
          '已根据多维特征与 L2 归一化图像特征余弦相似度完成联合重排归因。',
      });
    }
  });

  // 6. P1-3 Independent Evaluation Benchmark Endpoint
  app.post('/api/eval/run', (req, res) => {
    const { datasetKey = 'dataset', config } = req.body || {};
    const validKey = ['dataset', 'dataset_control', 'dataset_blind'].includes(datasetKey)
      ? datasetKey
      : 'dataset';
    const report = runDatasetEvaluation(validKey, config);
    return res.json(report);
  });

  // 7. Hybrid RAG + Tool-Calling AI Assistant Endpoints
  app.get('/api/agent/status', (_req, res) => {
    return res.json(getAgentStatusPayload());
  });

  app.get('/api/rag/documents', (_req, res) => {
    const docs = campusRagService.listDocuments();
    return res.json({
      ok: true,
      count: docs.length,
      documents: docs,
    });
  });

  app.post('/api/rag/query', async (req, res) => {
    const body = req.body || {};
    const query = typeof body.query === 'string' ? body.query.trim().slice(0, 500) : '';
    if (!query) {
      return res.status(400).json({ error: '缺少检索查询内容 query' });
    }
    const rawTopK = Number(body.topK ?? body.top_k ?? 3);
    const topK = Number.isFinite(rawTopK) ? Math.max(1, Math.min(6, Math.floor(rawTopK))) : 3;
    const includeVisual = body.includeVisual !== false && body.include_visual !== false;
    const itemType: 'lost' | 'found' | 'all' =
      body.itemType === 'lost' || body.itemType === 'found' ? body.itemType : 'all';

    const t0 = performance.now();
    try {
      const knowledgeHits = campusRagService.retrieveKnowledge(query, topK);
      let visualHits: Array<Record<string, unknown>> = [];

      if (includeVisual) {
        const snapshot = await loadLiveCampusSnapshot();
        const rawVisual = await campusRagService.crossModalTextToImageSearch({
          ai,
          items: snapshot.items,
          embeddings: snapshot.embeddings,
          query,
          topK,
          itemType,
        });
        visualHits = rawVisual.map((v) => ({
          itemId: v.item.id,
          type: v.item.type,
          title: v.item.title,
          campusCategory: v.item.campusCategory,
          location: v.item.location,
          imageUrl: v.item.imageUrl,
          visualSimilarity: v.visualSimilarity,
          rawCosine: v.rawCosine,
          retrievalMethod: v.retrievalMethod,
        }));
      }

      return res.json({
        ok: true,
        query,
        knowledgeHits,
        visualHits,
        ragStatus: campusRagService.getStatus(),
        latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      });
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error('[/api/rag/query] Error:', errMsg);
      return res.status(502).json({ error: `RAG 检索失败: ${errMsg}` });
    }
  });

  app.post('/api/agent/chat', async (req, res) => {
    const body = req.body || {};
    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (messages.length === 0 || messages.length > 20) {
      return res.status(400).json({ error: 'messages 参数无效（需包含 1 至 20 条对话消息）' });
    }
    const currentUser =
      body.currentUser && typeof body.currentUser === 'object' ? body.currentUser : {};

    try {
      const snapshot = await loadLiveCampusSnapshot();
      const result = await runCampusAgentChat({
        ai,
        messages,
        currentUser,
        snapshot,
      });
      return res.json({ ok: true, ...result });
    } catch (err: unknown) {
      if (err instanceof AgentServiceError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error('[/api/agent/chat] Unexpected error:', errMsg);
      return res.status(502).json({ error: `AI 助手服务异常: ${errMsg}` });
    }
  });

  app.post('/api/agent/chat/stream', async (req, res) => {
    const body = req.body || {};
    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (messages.length === 0 || messages.length > 20) {
      return res.status(400).json({ error: 'messages 参数无效（需包含 1 至 20 条对话消息）' });
    }
    const currentUser =
      body.currentUser && typeof body.currentUser === 'object' ? body.currentUser : {};

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let clientClosed = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        clientClosed = true;
      }
    });

    const writeSse = (event: string, payload: unknown) => {
      if (clientClosed || res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    try {
      writeSse('status', { text: '正在理解你的需求...', status: '正在理解你的需求...' });
      const snapshot = await loadLiveCampusSnapshot();
      const result = await runCampusAgentChat({
        ai,
        messages,
        currentUser,
        snapshot,
        callbacks: {
          onStatus: (statusText) => writeSse('status', { text: statusText, status: statusText }),
          onMeta: (meta) =>
            writeSse('meta', {
              ragSources: meta.ragSources,
              recommendedItems: meta.recommendedItems,
              publishDraft: meta.publishDraft,
            }),
          onDelta: (deltaText) => writeSse('delta', { text: deltaText }),
        },
      });
      writeSse('done', {
        reply: result.reply,
        ragSources: result.ragSources,
        recommendedItems: result.recommendedItems,
        publishDraft: result.publishDraft,
        latencyMs: result.latencyMs,
      });
    } catch (err: unknown) {
      const errMsg =
        err instanceof AgentServiceError
          ? err.message
          : err instanceof Error
          ? `AI 助手服务异常: ${err.message}`
          : 'AI 助手服务异常，请稍后重试';
      writeSse('error', { error: errMsg });
    } finally {
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  // Serve public directory (including /images/item_*.jpg) in both dev and deployed Cloud Run production builds
  const publicPath = path.join(__dirname, 'public');
  const staticImageOpts = { maxAge: '7d', immutable: false };
  app.use('/images', express.static(path.join(publicPath, 'images'), staticImageOpts));
  app.use('/src/assets/images', express.static(path.join(publicPath, 'images'), staticImageOpts));
  app.use(express.static(publicPath));

  const httpServer = http.createServer(app);

  if (process.env.NODE_ENV !== 'production') {
    const isHmrDisabled = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: isHmrDisabled ? false : { server: httpServer },
      },
      appType: 'spa',
    });
    if (isHmrDisabled) {
      // Vite 8 still injects /@vite/client and attempts a WebSocket connection to port 24678
      // in middlewareMode even when server.hmr is false, throwing an unhandled rejection
      // ("WebSocket closed without opened.") behind single-port reverse proxies.
      app.get('/@vite/client', async (_req, res, next) => {
        try {
          const result = await vite.transformRequest('/@vite/client');
          if (!result?.code) return next();
          const patched = result.code.replace(
            'transport.connect(createHMRHandler(handleMessage));',
            '/* HMR WebSocket disabled via DISABLE_HMR=true */'
          );
          res.type('application/javascript').send(patched);
        } catch (err) {
          next(err);
        }
      });
    }
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const PORT = Number(process.env.PORT) || 3000;
  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`[Campus Lost & Found Server] Listening on http://0.0.0.0:${PORT} (Model: ${GEMINI_MODEL})`);
  });
}

startServer();
