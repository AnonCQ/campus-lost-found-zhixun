/**
 * Firestore Persistence Layer (All Collections, Server-Side Seed Invocation, Caching & Idempotency)
 *
 * Uses Firebase Firestore exclusively (never localStorage for application data).
 * Calls ensureAnonymousOrActiveSession() before any Firestore read/write.
 */

import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  db,
  ensureAnonymousOrActiveSession,
  getCampusAuthHeaders,
  handleFirestoreError,
  OperationType,
} from '../lib/firebase';
import {
  ADMIN_WHITELIST_EMAIL,
  ALGORITHM_VERSION,
  AuditLog,
  CampusCategory,
  ClaimRecord,
  DEFAULT_MATCHING_CONFIG,
  EMBEDDING_MODEL_VERSION,
  GEMINI_MODEL,
  getDeterministicEmbeddingId,
  HandoverMode,
  ImageEmbedding,
  LostFoundItem,
  MatchingWeightsConfig,
  MatchFeedback,
  MatchRecord,
  MessageRecord,
  RECOGNITION_MODEL_VERSION,
  RecognitionTask,
  resolveClaimRoleActors,
  UserProfile,
  UserReviewRecord,
  WalletTransaction,
} from '../types/models';
import {
  executeThreeWayRecallAndRerank,
  getDeterministicMatchId,
  l2Normalize,
} from './matchingEngine';

const API_BASE = typeof window === 'undefined' ? 'http://localhost:3000' : '';

async function fetchWithTimeout(
  url: string,
  options: RequestInit,
  timeoutMs = 12000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw new Error(`服务请求超时（>${Math.round(timeoutMs / 1000)}秒），请点击重试`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function stripUndefined<T extends Record<string, any>>(obj: T): T {
  const cleaned: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      cleaned[k] = v;
    }
  }
  return cleaned as T;
}

// Lazy in-memory cache for 3072D image_embeddings so initial feed paint never downloads multi-MB vector payloads
const clientEmbeddingsById = new Map<string, ImageEmbedding>();
const clientEmbeddingsByShaAndModel = new Map<string, ImageEmbedding>();
let clientEmbeddingsLoaded = false;
let clientEmbeddingsLoadPromise: Promise<ImageEmbedding[]> | null = null;

export function primeClientEmbeddingCache(input: ImageEmbedding | ImageEmbedding[] | undefined | null): void {
  if (!input) return;
  const list = Array.isArray(input) ? input : [input];
  for (const emb of list) {
    if (!emb || !emb.id) continue;
    clientEmbeddingsById.set(emb.id, emb);
    if (emb.sha256) {
      const modelVer = emb.modelVersion || EMBEDDING_MODEL_VERSION;
      clientEmbeddingsByShaAndModel.set(`${emb.sha256}_${modelVer}`, emb);
    }
  }
}

export function getCachedClientEmbeddings(): ImageEmbedding[] {
  return Array.from(clientEmbeddingsById.values());
}

export async function ensureClientEmbeddingsLoaded(forceRefresh = false): Promise<ImageEmbedding[]> {
  if (clientEmbeddingsLoaded && !forceRefresh && clientEmbeddingsById.size > 0) {
    return getCachedClientEmbeddings();
  }
  if (clientEmbeddingsLoadPromise && !forceRefresh) {
    return clientEmbeddingsLoadPromise;
  }
  clientEmbeddingsLoadPromise = (async () => {
    await ensureAnonymousOrActiveSession();
    try {
      const embSnap = await getDocs(collection(db, 'image_embeddings'));
      const embeddings = embSnap.docs.map((d) => d.data() as ImageEmbedding);
      if (forceRefresh) {
        clientEmbeddingsById.clear();
        clientEmbeddingsByShaAndModel.clear();
      }
      primeClientEmbeddingCache(embeddings);
      clientEmbeddingsLoaded = true;
      return getCachedClientEmbeddings();
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, 'image_embeddings');
    }
  })().finally(() => {
    clientEmbeddingsLoadPromise = null;
  });
  return clientEmbeddingsLoadPromise;
}

function buildAuditLogEntry(
  actor: UserProfile,
  action: string,
  targetId: string,
  detail: string
): AuditLog {
  const id = `audit_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  return {
    id,
    actorUid: actor.uid,
    actorName: actor.displayName,
    actorRole: actor.role,
    action,
    targetId,
    detail: detail.slice(0, 950),
    createdAt: new Date().toISOString(),
  };
}

export async function fetchAllDataBundle(): Promise<{
  users: UserProfile[];
  items: LostFoundItem[];
  embeddings: ImageEmbedding[];
  tasks: RecognitionTask[];
  matches: MatchRecord[];
  feedbacks: MatchFeedback[];
  claims: ClaimRecord[];
  messages: MessageRecord[];
  auditLogs: AuditLog[];
}> {
  await ensureAnonymousOrActiveSession();
  try {
    const [
      usersSnap,
      itemsSnap,
      embeddings,
      tasksSnap,
      matchesSnap,
      fbSnap,
      claimsSnap,
      msgSnap,
      auditSnap,
    ] = await Promise.all([
      getDocs(collection(db, 'users')),
      getDocs(collection(db, 'items')),
      ensureClientEmbeddingsLoaded(true),
      getDocs(collection(db, 'recognition_tasks')),
      getDocs(collection(db, 'matches')),
      getDocs(collection(db, 'match_feedback')),
      getDocs(collection(db, 'claims')),
      getDocs(collection(db, 'messages')),
      getDocs(collection(db, 'audit_logs')),
    ]);

    const users = usersSnap.docs.map((d) => d.data() as UserProfile);
    const items = itemsSnap.docs
      .map((d) => d.data() as LostFoundItem)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const tasks = tasksSnap.docs
      .map((d) => d.data() as RecognitionTask)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const matches = matchesSnap.docs
      .map((d) => d.data() as MatchRecord)
      .sort((a, b) => b.totalScore - a.totalScore);
    const feedbacks = fbSnap.docs
      .map((d) => d.data() as MatchFeedback)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const claims = claimsSnap.docs
      .map((d) => d.data() as ClaimRecord)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const messages = msgSnap.docs
      .map((d) => d.data() as MessageRecord)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const auditLogs = auditSnap.docs
      .map((d) => d.data() as AuditLog)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    return { users, items, embeddings, tasks, matches, feedbacks, claims, messages, auditLogs };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'items');
  }
}

/**
 * Step 2: Calls the Node server's idempotent POST /api/seed endpoint to initialize or reset
 * the deterministic demo items and their shared vectors. Reset mode requires an authenticated admin session.
 */
export async function resetToDeterministic12DemoData(
  actor?: UserProfile,
  mode: 'if_empty' | 'reset' = 'if_empty'
): Promise<void> {
  await ensureAnonymousOrActiveSession();
  const authHeaders = await getCampusAuthHeaders();
  const resp = await fetch(`${API_BASE}/api/seed`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    credentials: 'include',
    body: JSON.stringify({ mode, actor }),
  });
  if (!resp.ok) {
    const errData = await resp.json().catch(() => ({}));
    throw new Error(errData.error || `Server seed failed with status ${resp.status}`);
  }
}

export async function upsertUserProfile(profile: UserProfile): Promise<void> {
  await ensureAnonymousOrActiveSession();
  const path = `users/${profile.uid}`;
  try {
    await setDoc(doc(db, 'users', profile.uid), stripUndefined(profile), { merge: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function recordAuditLog(
  actor: UserProfile,
  action: string,
  targetId: string,
  detail: string
): Promise<void> {
  await ensureAnonymousOrActiveSession();
  const entry = buildAuditLogEntry(actor, action, targetId, detail);
  try {
    await setDoc(doc(db, 'audit_logs', entry.id), stripUndefined(entry));
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `audit_logs/${entry.id}`);
  }
}

/**
 * P0-2: Lookup cached embedding strictly by (sha256, modelVersion).
 * Checks in-memory RAM cache first (<0.1ms), then deterministic Firestore ID / (sha256, modelVersion) query,
 * and encodes via /api/embeddings/encode only on a true cache miss.
 */
export async function getOrEncodeCachedEmbedding(params: {
  sha256: string;
  itemId: string;
  base64Image?: string;
  mimeType?: string;
  imageUrl?: string;
  title: string;
  description: string;
  categoryHint: string;
  colorHint: string;
}): Promise<{ embedding: ImageEmbedding; cacheHit: boolean }> {
  const modelVersion = EMBEDDING_MODEL_VERSION;
  const embeddingId = getDeterministicEmbeddingId(params.sha256, modelVersion);
  const memHit =
    clientEmbeddingsById.get(embeddingId) ||
    clientEmbeddingsByShaAndModel.get(`${params.sha256}_${modelVersion}`);
  if (memHit && Array.isArray(memHit.vector) && memHit.vector.length > 0) {
    return { embedding: memHit, cacheHit: true };
  }

  await ensureAnonymousOrActiveSession();
  const path = `image_embeddings/${embeddingId}`;

  try {
    // 1. Direct lookup by deterministic ID emb_${imageHash}_${modelVersion}
    const existingSnap = await getDoc(doc(db, 'image_embeddings', embeddingId));
    if (existingSnap.exists()) {
      const found = existingSnap.data() as ImageEmbedding;
      primeClientEmbeddingCache(found);
      return {
        embedding: found,
        cacheHit: true,
      };
    }

    // 2. Query by (sha256, modelVersion) pair to guarantee zero duplicate docs for the same pair
    const pairQuery = query(
      collection(db, 'image_embeddings'),
      where('sha256', '==', params.sha256),
      where('modelVersion', '==', modelVersion)
    );
    const pairSnap = await getDocs(pairQuery);
    if (!pairSnap.empty) {
      const found = pairSnap.docs[0].data() as ImageEmbedding;
      primeClientEmbeddingCache(found);
      return {
        embedding: found,
        cacheHit: true,
      };
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }

  const resp = await fetchWithTimeout(
    `${API_BASE}/api/embeddings/encode`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sha256: params.sha256,
        base64Image: params.base64Image,
        mimeType: params.mimeType,
        imageUrl: params.imageUrl,
        title: params.title,
        description: params.description,
        categoryHint: params.categoryHint,
        colorHint: params.colorHint,
      }),
    },
    12000
  );

  if (!resp.ok) {
    const errBody = await resp.json().catch(() => ({}));
    throw new Error(
      errBody.error || `图像特征编码接口 (/api/embeddings/encode) 返回错误状态码 ${resp.status}`
    );
  }

  const data = await resp.json();
  if (!Array.isArray(data.vector) || data.vector.length === 0) {
    throw new Error('图像特征编码服务未返回有效特征数据');
  }

  const vector = l2Normalize(data.vector);
  const actualModelVersion = data.modelVersion || modelVersion;
  const finalEmbeddingId = getDeterministicEmbeddingId(params.sha256, actualModelVersion);

  const newEmbedding: ImageEmbedding = {
    id: finalEmbeddingId,
    sha256: params.sha256,
    modelVersion: actualModelVersion,
    dimension: vector.length,
    vector,
    itemId: params.itemId,
    visualSummary: (data.visualSummary || `${params.categoryHint} · ${params.colorHint}`).slice(0, 200),
    createdAt: new Date().toISOString(),
  };

  primeClientEmbeddingCache(newEmbedding);

  try {
    await setDoc(doc(db, 'image_embeddings', finalEmbeddingId), stripUndefined(newEmbedding));
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `image_embeddings/${finalEmbeddingId}`);
  }

  return { embedding: newEmbedding, cacheHit: false };
}

function sanitizeAvatarUrl(raw: string | undefined, fallback: string | undefined): string | undefined {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (/^data:image\/(jpeg|jpg|png|webp|svg\+xml);base64,/i.test(trimmed)) {
    if (trimmed.length > 65536) {
      throw new Error('头像图片体积过大，请重新选择图片后保存');
    }
    return trimmed;
  }
  if (/^(https?:\/\/|\/)/i.test(trimmed)) {
    return trimmed.slice(0, 2048);
  }
  return fallback;
}

export async function updateUserProfileInFirestore(
  uid: string,
  updates: {
    displayName: string;
    email: string;
    phone?: string;
    studentId?: string;
    department?: string;
    className?: string;
    bio?: string;
    birthday?: string;
    avatarUrl?: string;
  },
  currentProfile: UserProfile
): Promise<UserProfile> {
  await ensureAnonymousOrActiveSession();
  const now = new Date().toISOString();
  const safeAvatarUrl = sanitizeAvatarUrl(updates.avatarUrl, currentProfile.avatarUrl);
  const updated: UserProfile = {
    ...currentProfile,
    uid,
    displayName: updates.displayName.trim().slice(0, 90) || currentProfile.displayName,
    email: updates.email.trim().slice(0, 240) || currentProfile.email,
    phone: updates.phone !== undefined ? updates.phone.trim().slice(0, 30) : currentProfile.phone,
    studentId:
      updates.studentId !== undefined ? updates.studentId.trim().slice(0, 60) : currentProfile.studentId,
    department:
      updates.department !== undefined ? updates.department.trim().slice(0, 120) : currentProfile.department,
    className:
      updates.className !== undefined ? updates.className.trim().slice(0, 120) : currentProfile.className,
    bio:
      updates.bio !== undefined ? updates.bio.trim().slice(0, 280) : currentProfile.bio,
    birthday:
      updates.birthday !== undefined ? updates.birthday.trim().slice(0, 30) : currentProfile.birthday,
    avatarUrl: safeAvatarUrl,
    updatedAt: now,
  };
  const path = `users/${uid}`;
  try {
    await setDoc(doc(db, 'users', uid), stripUndefined(updated), { merge: true });
    await recordAuditLog(
      updated,
      'USER_PROFILE_UPDATE',
      uid,
      `用户更新个人资料：昵称=[${updated.displayName}]，院校班级=[${updated.department || ''} ${updated.className || ''}]`
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
  return updated;
}

const pendingBrowsingHistoryTimers = new Map<string, ReturnType<typeof setTimeout>>();

export async function recordUserBrowsingHistory(
  currentProfile: UserProfile,
  itemId: string
): Promise<UserProfile> {
  const prevIds = Array.isArray(currentProfile.browsedItemIds)
    ? currentProfile.browsedItemIds
    : [];
  if (prevIds[0] === itemId) {
    return currentProfile;
  }
  const nextIds = [itemId, ...prevIds.filter((id) => id !== itemId)].slice(0, 30);
  const now = new Date().toISOString();
  const updated: UserProfile = {
    ...currentProfile,
    browsedItemIds: nextIds,
    updatedAt: now,
  };

  const prevTimer = pendingBrowsingHistoryTimers.get(currentProfile.uid);
  if (prevTimer) clearTimeout(prevTimer);
  const timer = setTimeout(() => {
    pendingBrowsingHistoryTimers.delete(currentProfile.uid);
    void (async () => {
      try {
        await ensureAnonymousOrActiveSession();
        await setDoc(doc(db, 'users', currentProfile.uid), stripUndefined(updated), { merge: true });
      } catch (error) {
        console.warn('[Firestore] Debounced browsing history write warning:', error);
      }
    })();
  }, 1200);
  pendingBrowsingHistoryTimers.set(currentProfile.uid, timer);

  return updated;
}

export async function clearUserBrowsingHistory(
  currentProfile: UserProfile
): Promise<UserProfile> {
  const prevTimer = pendingBrowsingHistoryTimers.get(currentProfile.uid);
  if (prevTimer) {
    clearTimeout(prevTimer);
    pendingBrowsingHistoryTimers.delete(currentProfile.uid);
  }
  await ensureAnonymousOrActiveSession();
  const now = new Date().toISOString();
  const updated: UserProfile = {
    ...currentProfile,
    browsedItemIds: [],
    updatedAt: now,
  };
  try {
    await setDoc(doc(db, 'users', currentProfile.uid), stripUndefined(updated), { merge: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${currentProfile.uid}`);
  }
  return updated;
}

export async function markNotificationsReadInFirestore(
  currentProfile: UserProfile,
  notificationIds: string[]
): Promise<UserProfile> {
  await ensureAnonymousOrActiveSession();
  const cleanIncoming = notificationIds
    .map((id) => id.trim())
    .filter((id) => id.length > 0 && id.length <= 180);
  if (cleanIncoming.length === 0) return currentProfile;

  const prevIds = Array.isArray(currentProfile.readNotificationIds)
    ? currentProfile.readNotificationIds
    : [];
  const mergedSet = new Set<string>([...prevIds, ...cleanIncoming]);
  if (mergedSet.size === prevIds.length && cleanIncoming.every((id) => prevIds.includes(id))) {
    return currentProfile;
  }

  const nextIds = Array.from(mergedSet).slice(-180);
  const now = new Date().toISOString();
  const updated: UserProfile = {
    ...currentProfile,
    readNotificationIds: nextIds,
    updatedAt: now,
  };
  try {
    await setDoc(doc(db, 'users', currentProfile.uid), stripUndefined(updated), { merge: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${currentProfile.uid}`);
  }
  return updated;
}

export async function updateUserDarkModePreference(
  currentProfile: UserProfile,
  darkMode: boolean
): Promise<UserProfile> {
  await ensureAnonymousOrActiveSession();
  const now = new Date().toISOString();
  const updated: UserProfile = {
    ...currentProfile,
    darkMode,
    updatedAt: now,
  };
  try {
    await setDoc(doc(db, 'users', currentProfile.uid), stripUndefined(updated), { merge: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${currentProfile.uid}`);
  }
  return updated;
}

export async function updateUserPushNotifyPreference(
  currentProfile: UserProfile,
  pushNotifyEnabled: boolean
): Promise<UserProfile> {
  await ensureAnonymousOrActiveSession();
  const now = new Date().toISOString();
  const updated: UserProfile = {
    ...currentProfile,
    pushNotifyEnabled,
    updatedAt: now,
  };
  try {
    await setDoc(doc(db, 'users', currentProfile.uid), stripUndefined(updated), { merge: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${currentProfile.uid}`);
  }
  return updated;
}

function getAvailableWalletBalance(profile: UserProfile): number {
  return typeof profile.walletBalance === 'number' ? profile.walletBalance : 85;
}

export async function recordBountyWalletTransaction(
  currentProfile: UserProfile,
  txInput: {
    title: string;
    type: 'income' | 'expense';
    amount: number;
    itemId?: string;
    counterpartyName?: string;
  }
): Promise<UserProfile> {
  await ensureAnonymousOrActiveSession();
  const now = new Date().toISOString();
  const cleanAmount = Math.max(1, Math.round(Number(txInput.amount) || 0));
  const prevBalance = getAvailableWalletBalance(currentProfile);
  if (txInput.type === 'expense' && prevBalance < cleanAmount) {
    throw new Error(`钱包可用余额不足（当前 ¥${prevBalance}，需支付 ¥${cleanAmount}）`);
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
    createdAt: now,
  });

  const prevList = Array.isArray(currentProfile.walletTransactions)
    ? currentProfile.walletTransactions
    : [];
  const nextList = [newTx, ...prevList].slice(0, 40);

  const updated: UserProfile = {
    ...currentProfile,
    walletBalance: nextBalance,
    walletTransactions: nextList,
    updatedAt: now,
  };

  try {
    const existingSnap = await getDoc(doc(db, 'users', currentProfile.uid));
    if (existingSnap.exists()) {
      await updateDoc(doc(db, 'users', currentProfile.uid), {
        walletBalance: nextBalance,
        walletTransactions: nextList,
        updatedAt: now,
      });
    } else {
      await setDoc(doc(db, 'users', currentProfile.uid), stripUndefined(updated), { merge: true });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${currentProfile.uid}`);
  }
  return updated;
}

export async function addUserReviewInFirestore(
  currentProfile: UserProfile,
  reviewInput: {
    reviewerName: string;
    roleTag: '失主评价' | '拾主评价';
    rating?: '好评' | '中评' | '差评';
    content: string;
    itemTitle: string;
  }
): Promise<UserProfile> {
  await ensureAnonymousOrActiveSession();
  const now = new Date().toISOString();
  const newReview: UserReviewRecord = {
    id: `rev_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    reviewerName: reviewInput.reviewerName.trim().slice(0, 50) || '热心同学',
    roleTag: reviewInput.roleTag,
    rating: reviewInput.rating || '好评',
    content: reviewInput.content.trim().slice(0, 300),
    itemTitle: reviewInput.itemTitle.trim().slice(0, 120),
    createdAt: now,
  };

  const prevReviews = Array.isArray(currentProfile.reviews) ? currentProfile.reviews : [];
  const nextReviews = [newReview, ...prevReviews].slice(0, 40);

  const updated: UserProfile = {
    ...currentProfile,
    reviews: nextReviews,
    updatedAt: now,
  };

  try {
    await setDoc(doc(db, 'users', currentProfile.uid), stripUndefined(updated), { merge: true });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${currentProfile.uid}`);
  }
  return updated;
}

export async function updateUserItemInFirestore(
  item: LostFoundItem,
  updates: {
    title: string;
    description: string;
    campusCategory: CampusCategory;
    color?: string;
    brand?: string;
    locationArea: string;
    locationDetail?: string;
    rewardAmount?: number;
    conditionText?: string;
    verificationQuestion?: string;
  },
  actor: UserProfile
): Promise<LostFoundItem> {
  await ensureAnonymousOrActiveSession();
  const now = new Date().toISOString();
  const cleanArea = (updates.locationArea || '').trim().slice(0, 60);
  const cleanDetail = (updates.locationDetail || '').trim().slice(0, 140);
  const composedLocation = cleanArea
    ? cleanDetail
      ? `${cleanArea} · ${cleanDetail}`
      : cleanArea
    : item.location;

  const finalReward =
    item.type === 'lost' && typeof updates.rewardAmount === 'number'
      ? Math.max(0, Math.min(9999, Math.round(updates.rewardAmount)))
      : item.rewardAmount;

  if (item.type === 'lost' && typeof finalReward === 'number' && finalReward > 0) {
    const actorSnap = await getDoc(doc(db, 'users', actor.uid)).catch(() => null);
    const liveActor = actorSnap?.exists() ? (actorSnap.data() as UserProfile) : actor;
    const availableBalance = getAvailableWalletBalance(liveActor);
    const maxAllowed = Math.max(availableBalance, item.rewardAmount || 0);
    if (finalReward > maxAllowed) {
      throw new Error(
        `悬赏金额（¥${finalReward}）超出当前钱包可用余额（¥${availableBalance}），请调低悬赏金额后再保存`
      );
    }
  }

  const updatedItem: LostFoundItem = {
    ...item,
    title: updates.title.trim().slice(0, 190) || item.title,
    description: updates.description.trim().slice(0, 1900) || item.description,
    campusCategory: updates.campusCategory || item.campusCategory,
    color: updates.color !== undefined ? updates.color.trim().slice(0, 60) : item.color,
    brand: updates.brand !== undefined ? updates.brand.trim().slice(0, 100) : item.brand,
    rewardAmount: finalReward,
    locationArea: cleanArea || item.locationArea,
    locationDetail: cleanDetail,
    location: composedLocation.slice(0, 190),
    conditionText:
      updates.conditionText !== undefined ? updates.conditionText.trim().slice(0, 120) : item.conditionText,
    verificationQuestion:
      updates.verificationQuestion !== undefined
        ? updates.verificationQuestion.trim().slice(0, 280)
        : item.verificationQuestion,
    updatedAt: now,
  };

  try {
    const auditEntry = buildAuditLogEntry(
      actor,
      'ITEM_EDIT',
      item.id,
      `用户 [${actor.displayName}] 编辑帖子 [${updatedItem.title}]，地点=[${updatedItem.location}]，悬赏=[¥${updatedItem.rewardAmount || 0}]`
    );
    const editBatch = writeBatch(db);
    editBatch.set(doc(db, 'items', item.id), stripUndefined(updatedItem));
    editBatch.set(doc(db, 'audit_logs', auditEntry.id), stripUndefined(auditEntry));
    await editBatch.commit();

    if (updatedItem.status !== 'delisted' && updatedItem.status !== 'returned') {
      const [itemsSnap, matchesSnap, embeddings] = await Promise.all([
        getDocs(collection(db, 'items')),
        getDocs(collection(db, 'matches')),
        ensureClientEmbeddingsLoaded(),
      ]);
      const allItems = itemsSnap.docs.map((d) => d.data() as LostFoundItem);
      const allMatches = matchesSnap.docs.map((d) => d.data() as MatchRecord);
      const mergedItems = [
        updatedItem,
        ...allItems.filter(
          (i) => i.id !== updatedItem.id && i.status !== 'delisted' && i.status !== 'returned'
        ),
      ];
      await runAndPersistMatchesForItem(
        updatedItem,
        mergedItems,
        embeddings,
        allMatches
      );
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `items/${item.id}`);
  }
  return updatedItem;
}

export async function toggleUserItemListingStatus(
  item: LostFoundItem,
  nextStatus: 'delisted' | 'open',
  actor: UserProfile,
  existingMatches: MatchRecord[] = []
): Promise<LostFoundItem> {
  await ensureAnonymousOrActiveSession();
  const now = new Date().toISOString();
  const updatedItem: LostFoundItem = {
    ...item,
    status: nextStatus,
    updatedAt: now,
  };

  try {
    const auditEntry = buildAuditLogEntry(
      actor,
      nextStatus === 'delisted' ? 'ITEM_USER_DELIST' : 'ITEM_USER_RELIST',
      item.id,
      `用户 [${actor.displayName}] 将帖子 [${item.title}] 状态变更为 ${nextStatus === 'delisted' ? '已下架 (delisted)' : '重新上架 (open)'}`
    );
    const batch = writeBatch(db);
    batch.set(doc(db, 'items', item.id), stripUndefined(updatedItem));
    batch.set(doc(db, 'audit_logs', auditEntry.id), stripUndefined(auditEntry));
    if (nextStatus === 'delisted') {
      const matchesToRemove = existingMatches.filter(
        (m) => m.lostItemId === item.id || m.foundItemId === item.id
      );
      for (const m of matchesToRemove) {
        batch.delete(doc(db, 'matches', m.id));
      }
    }
    await batch.commit();

    // [G1] When an item transitions delisted -> open, recompute and re-persist its >= 58.0 matches
    if (nextStatus === 'open') {
      const [itemsSnap, matchesSnap, embeddings] = await Promise.all([
        getDocs(collection(db, 'items')),
        getDocs(collection(db, 'matches')),
        ensureClientEmbeddingsLoaded(),
      ]);
      const allItems = itemsSnap.docs.map((d) => d.data() as LostFoundItem);
      const allMatches = matchesSnap.docs.map((d) => d.data() as MatchRecord);
      const mergedItems = [
        updatedItem,
        ...allItems.filter(
          (i) => i.id !== updatedItem.id && i.status !== 'delisted' && i.status !== 'returned'
        ),
      ];
      await runAndPersistMatchesForItem(
        updatedItem,
        mergedItems,
        embeddings,
        allMatches
      );
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `items/${item.id}`);
  }
  return updatedItem;
}

/**
 * Creates a new Lost/Found item, creates its RecognitionTask (pending -> running -> succeeded/failed),
 * encodes or reuses its SHA-256 embedding (or pre-warmed AI result from photo selection), and triggers 3-way recall matching.
 */
export async function publishItemWithRecognitionWorkflow(params: {
  draftItemId?: string;
  userManuallySelectedCategory?: boolean;
  type: 'lost' | 'found';
  title: string;
  description: string;
  campusCategory: CampusCategory;
  color: string;
  quantity: number;
  brand: string;
  rewardAmount?: number;
  locationArea?: string;
  locationDetail?: string;
  location: string;
  eventTime: string;
  conditionText: string;
  verificationQuestion?: string;
  verificationAnswerHint?: string;
  imageUrl?: string;
  storagePath?: string;
  imageSha256?: string;
  base64Image?: string;
  mimeType?: string;
  actor: UserProfile;
  knownItems?: LostFoundItem[];
  prewarmedRecognition?: Record<string, any> | null;
  prewarmedEmbedding?: { embedding: ImageEmbedding; cacheHit: boolean } | null;
  onTaskStatusChange?: (status: RecognitionTask['status'], task: RecognitionTask) => void;
}): Promise<{
  item: LostFoundItem;
  task: RecognitionTask;
  cacheHit: boolean;
  embedding?: ImageEmbedding;
}> {
  await ensureAnonymousOrActiveSession();
  const plannedReward =
    params.type === 'lost' && typeof params.rewardAmount === 'number'
      ? Math.max(0, Math.min(9999, Math.round(params.rewardAmount)))
      : 0;
  if (params.type === 'lost' && plannedReward > 0) {
    const availableFromActor = getAvailableWalletBalance(params.actor);
    if (plannedReward > availableFromActor) {
      const actorSnap = await getDoc(doc(db, 'users', params.actor.uid)).catch(() => null);
      const liveActor = actorSnap?.exists() ? (actorSnap.data() as UserProfile) : params.actor;
      const availableBalance = getAvailableWalletBalance(liveActor);
      if (plannedReward > availableBalance) {
        throw new Error(
          `悬赏金额（¥${plannedReward}）超出当前钱包可用余额（¥${availableBalance}），请调低悬赏金额后再发布`
        );
      }
    } else {
      const actorSnap = await getDoc(doc(db, 'users', params.actor.uid)).catch(() => null);
      const liveActor = actorSnap?.exists() ? (actorSnap.data() as UserProfile) : params.actor;
      const availableBalance = getAvailableWalletBalance(liveActor);
      if (plannedReward > availableBalance) {
        throw new Error(
          `悬赏金额（¥${plannedReward}）超出当前钱包可用余额（¥${availableBalance}），请调低悬赏金额后再发布`
        );
      }
    }
  }

  const now = new Date().toISOString();
  const cleanTitle = params.title.trim().slice(0, 190);
  let itemId =
    params.draftItemId && /^[a-zA-Z0-9_-]+$/.test(params.draftItemId)
      ? params.draftItemId
      : `item_${params.type}_${Date.now()}`;

  const lookupExistingItemEmbedding = async (
    target: LostFoundItem
  ): Promise<ImageEmbedding | undefined> => {
    const candEmbId =
      target.embeddingId ||
      (target.imageSha256
        ? getDeterministicEmbeddingId(target.imageSha256, EMBEDDING_MODEL_VERSION)
        : '');
    if (!candEmbId) return undefined;
    const memEmb = clientEmbeddingsById.get(candEmbId);
    if (memEmb) return memEmb;
    try {
      const snap = await getDoc(doc(db, 'image_embeddings', candEmbId));
      if (snap.exists()) {
        const found = snap.data() as ImageEmbedding;
        primeClientEmbeddingCache(found);
        return found;
      }
      return undefined;
    } catch {
      return undefined;
    }
  };

  // Check-before-create guard: prevent duplicate items if a stalled publish already created the doc
  try {
    const knownExisting = params.knownItems?.find((it) => it.id === itemId);
    let existingData: LostFoundItem | undefined = knownExisting;
    if (!existingData) {
      const directSnap = await getDoc(doc(db, 'items', itemId));
      if (directSnap.exists()) {
        existingData = directSnap.data() as LostFoundItem;
      }
    }

    if (existingData) {
      if (existingData.recognitionStatus === 'succeeded' || existingData.status === 'matching') {
        const [existingTaskSnap, existingEmb] = await Promise.all([
          existingData.recognitionTaskId
            ? getDoc(doc(db, 'recognition_tasks', existingData.recognitionTaskId))
            : Promise.resolve(null),
          lookupExistingItemEmbedding(existingData),
        ]);
        return {
          item: existingData,
          task: (existingTaskSnap?.data() as RecognitionTask) || {
            id: existingData.recognitionTaskId || `task_${itemId}`,
            itemId,
            idempotencyKey: `idem_${itemId}`,
            status: 'succeeded',
            retryCount: 0,
            modelVersion: RECOGNITION_MODEL_VERSION,
            createdAt: existingData.createdAt,
          },
          cacheHit: true,
          embedding: existingEmb,
        };
      }
    } else {
      const fiveMinsAgo = Date.now() - 5 * 60 * 1000;
      let candidateOwnerItems: LostFoundItem[];
      if (Array.isArray(params.knownItems) && params.knownItems.length > 0) {
        candidateOwnerItems = params.knownItems.filter((it) => it.ownerUid === params.actor.uid);
      } else {
        const ownerQuery = query(
          collection(db, 'items'),
          where('ownerUid', '==', params.actor.uid)
        );
        const ownerSnap = await getDocs(ownerQuery);
        candidateOwnerItems = ownerSnap.docs.map((d) => d.data() as LostFoundItem);
      }
      const recentDup = candidateOwnerItems.find(
        (it) =>
          !it.isSeededDemo &&
          it.status !== 'delisted' &&
          it.type === params.type &&
          it.title.trim() === cleanTitle &&
          new Date(it.createdAt).getTime() >= fiveMinsAgo
      );
      if (recentDup) {
        if (recentDup.recognitionStatus === 'succeeded' || recentDup.status === 'matching') {
          const [existingTaskSnap, existingEmb] = await Promise.all([
            recentDup.recognitionTaskId
              ? getDoc(doc(db, 'recognition_tasks', recentDup.recognitionTaskId))
              : Promise.resolve(null),
            lookupExistingItemEmbedding(recentDup),
          ]);
          return {
            item: recentDup,
            task: (existingTaskSnap?.data() as RecognitionTask) || {
              id: recentDup.recognitionTaskId || `task_${recentDup.id}`,
              itemId: recentDup.id,
              idempotencyKey: `idem_${recentDup.id}`,
              status: 'succeeded',
              retryCount: 0,
              modelVersion: RECOGNITION_MODEL_VERSION,
              createdAt: recentDup.createdAt,
            },
            cacheHit: true,
            embedding: existingEmb,
          };
        }
        itemId = recentDup.id;
      }
    }
  } catch {
    // Proceed with itemId if lookup fails
  }

  const taskId = `task_${itemId}`;
  const sha = params.imageSha256 || `sha256_text_${itemId}`;
  const idempotencyKey = `idem_${itemId}_${sha.slice(0, 24)}`;

  const initialTask: RecognitionTask = {
    id: taskId,
    itemId,
    itemTitle: cleanTitle.slice(0, 180),
    idempotencyKey,
    status: 'pending',
    retryCount: 0,
    maxRetries: 3,
    modelVersion: RECOGNITION_MODEL_VERSION,
    createdAt: now,
    updatedAt: now,
  };

  const cleanArea = (params.locationArea || '').trim().slice(0, 60);
  const cleanDetail = (params.locationDetail || '').trim().slice(0, 140);
  const composedLocation = cleanArea
    ? cleanDetail
      ? `${cleanArea} · ${cleanDetail}`
      : cleanArea
    : params.location.slice(0, 190);

  const initialItem: LostFoundItem = {
    id: itemId,
    type: params.type,
    title: cleanTitle,
    description: params.description.slice(0, 1900),
    campusCategory: params.campusCategory,
    color: params.color || '未知',
    quantity: params.quantity || 1,
    brand: params.brand || '',
    rewardAmount:
      params.type === 'lost' && typeof params.rewardAmount === 'number'
        ? Math.max(0, Math.min(9999, Math.round(params.rewardAmount)))
        : 0,
    locationArea: cleanArea || undefined,
    locationDetail: cleanDetail || undefined,
    location: composedLocation.slice(0, 190),
    eventTime: params.eventTime,
    conditionText: params.conditionText || '正常',
    keywords: [],
    imageUrl: params.imageUrl || '',
    storagePath: params.storagePath || '',
    imageSha256: sha,
    recognitionTaskId: taskId,
    recognitionStatus: 'running',
    modelVersion: RECOGNITION_MODEL_VERSION,
    status: 'open',
    ownerUid: params.actor.uid,
    ownerName: params.actor.displayName,
    ownerEmail: params.actor.email,
    verificationQuestion: params.verificationQuestion?.slice(0, 280),
    verificationAnswerHint: params.verificationAnswerHint?.slice(0, 280),
    isSeededDemo: false,
    createdAt: now,
    updatedAt: now,
  };

  params.onTaskStatusChange?.('pending', initialTask);

  const runningTask: RecognitionTask = {
    ...initialTask,
    status: 'running',
    updatedAt: now,
  };

  const hasPrewarmedRecog = Boolean(
    params.prewarmedRecognition &&
      (params.prewarmedRecognition.mappedCampusCategory || params.prewarmedRecognition.rawModelClass)
  );
  const hasImageInput = Boolean(params.base64Image || params.imageUrl);
  const hasPrewarmedEmb = Boolean(!hasImageInput || params.prewarmedEmbedding?.embedding);

  // If AI wasn't pre-warmed yet, persist running status in a single atomic batch before awaiting AI
  if (!hasPrewarmedRecog || !hasPrewarmedEmb) {
    try {
      const startBatch = writeBatch(db);
      startBatch.set(doc(db, 'recognition_tasks', taskId), stripUndefined(runningTask));
      startBatch.set(doc(db, 'items', itemId), stripUndefined(initialItem));
      await startBatch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `items/${itemId}`);
    }
  }
  params.onTaskStatusChange?.('running', runningTask);

  const tStart = performance.now();
  try {
    const [recogSettled, embSettled] = await Promise.allSettled([
      hasPrewarmedRecog
        ? Promise.resolve(params.prewarmedRecognition as Record<string, any>)
        : fetchWithTimeout(
            `${API_BASE}/api/tasks/recognize`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                taskId,
                itemId,
                idempotencyKey,
                base64Image: params.base64Image,
                mimeType: params.mimeType,
                imageUrl: params.imageUrl,
                title: params.title,
                description: params.description,
                userCategoryHint: params.campusCategory,
              }),
            },
            12000
          ).then(async (r) => {
            if (!r.ok) {
              throw new Error(`HTTP ${r.status}`);
            }
            return (await r.json().catch(() => ({}))) as Record<string, any>;
          }),
      !hasImageInput
        ? Promise.resolve(null)
        : params.prewarmedEmbedding?.embedding
        ? Promise.resolve(params.prewarmedEmbedding)
        : getOrEncodeCachedEmbedding({
            sha256: sha,
            itemId,
            base64Image: params.base64Image,
            mimeType: params.mimeType,
            imageUrl: params.imageUrl,
            title: params.title,
            description: params.description,
            categoryHint: params.campusCategory,
            colorHint: params.color,
          }),
    ]);

    let recogData: Record<string, any> = {};
    if (recogSettled.status === 'fulfilled' && recogSettled.value) {
      recogData = recogSettled.value;
    } else {
      const reasonText =
        recogSettled.status === 'rejected'
          ? recogSettled.reason instanceof Error
            ? recogSettled.reason.message
            : String(recogSettled.reason)
          : '识别响应为空';
      recogData = {
        modelVersion: RECOGNITION_MODEL_VERSION,
        recognitionSource: 'fallback',
        isFallback: true,
        fallbackReason: `识别接口超时或降级 (${reasonText.slice(0, 120)})，已使用表单类别与特征向量继续完成发布与召回`,
        rawModelClass: 'unknown',
        mappedCampusCategory: params.campusCategory,
        confidence: 0.5,
        bbox: [0, 0, 0, 0],
        color: params.color || '未知',
        brand: params.brand || '',
        keywords: [],
      };
    }

    const latencyMs = Math.round(recogData.latencyMs || performance.now() - tStart);
    const mappedCat: CampusCategory =
      recogData.mappedCampusCategory || params.campusCategory || 'unknown';

    // M1: Automatically apply recognised campusCategory unless the user explicitly overrode the category manually
    const finalCampusCategory: CampusCategory =
      !params.userManuallySelectedCategory && mappedCat && mappedCat !== 'unknown'
        ? mappedCat
        : params.campusCategory !== 'unknown'
        ? params.campusCategory
        : mappedCat !== 'unknown'
        ? mappedCat
        : '数码电子';

    const embResult = embSettled.status === 'fulfilled' ? embSettled.value : null;
    if (embResult?.embedding) {
      primeClientEmbeddingCache(embResult.embedding);
    }
    const embErrorMsg =
      embSettled.status === 'rejected'
        ? embSettled.reason instanceof Error
          ? embSettled.reason.message
          : String(embSettled.reason)
        : undefined;

    const doneAt = new Date().toISOString();
    const succeededTask: RecognitionTask = {
      ...runningTask,
      status: embErrorMsg ? 'failed' : 'succeeded',
      modelVersion: recogData.modelVersion || RECOGNITION_MODEL_VERSION,
      recognitionSource: recogData.recognitionSource || 'model',
      isFallback: Boolean(recogData.isFallback),
      fallbackReason: recogData.fallbackReason
        ? String(recogData.fallbackReason).slice(0, 480)
        : undefined,
      errorMessage: embErrorMsg
        ? String(embErrorMsg).slice(0, 480)
        : recogData.fallbackReason
        ? String(recogData.fallbackReason).slice(0, 480)
        : undefined,
      rawModelClass: recogData.rawModelClass || 'unknown',
      mappedCampusCategory: mappedCat,
      confidence: typeof recogData.confidence === 'number' ? recogData.confidence : 0,
      bbox:
        Array.isArray(recogData.bbox) && recogData.bbox.length === 4
          ? (recogData.bbox.slice(0, 4) as [number, number, number, number])
          : [0, 0, 0, 0],
      detectedObjects: Array.isArray(recogData.detectedObjects)
        ? recogData.detectedObjects.slice(0, 10)
        : undefined,
      visualDescription: recogData.visualDescription
        ? String(recogData.visualDescription).slice(0, 500)
        : undefined,
      extractedColor: recogData.color || params.color || '未知',
      extractedBrand: recogData.brand || params.brand || '',
      extractedKeywords: Array.isArray(recogData.keywords) ? recogData.keywords.slice(0, 12) : [],
      latencyMs,
      cacheHit: Boolean(embResult?.cacheHit),
      embeddingId: embResult?.embedding?.id,
      updatedAt: doneAt,
    };

    const updatedItem: LostFoundItem = {
      ...initialItem,
      campusCategory: finalCampusCategory,
      rawModelClass: succeededTask.rawModelClass,
      color: params.color && params.color !== '未知' ? params.color : succeededTask.extractedColor || '未知',
      brand: params.brand || succeededTask.extractedBrand || '',
      keywords: succeededTask.extractedKeywords,
      embeddingId: embResult?.embedding?.id,
      recognitionStatus: 'succeeded',
      modelVersion: succeededTask.modelVersion,
      recognitionSource: succeededTask.recognitionSource,
      isFallback: succeededTask.isFallback,
      fallbackReason: succeededTask.fallbackReason,
      confidence: succeededTask.confidence,
      bbox: succeededTask.bbox,
      detectedObjects: succeededTask.detectedObjects,
      visualDescription: succeededTask.visualDescription,
      latencyMs,
      status: 'matching',
      updatedAt: doneAt,
    };

    const auditEntry = buildAuditLogEntry(
      params.actor,
      'ITEM_PUBLISH_AND_RECOGNIZE',
      itemId,
      `发布${params.type === 'lost' ? '失物' : '拾物'} [${updatedItem.title}]，识别来源=[${succeededTask.isFallback ? 'Fallback降级' : `${GEMINI_MODEL}模型`}]，原始类 [${succeededTask.rawModelClass}] -> 校园类 [${updatedItem.campusCategory}]，置信度=${((succeededTask.confidence || 0) * 100).toFixed(1)}%，特征缓存命中=${Boolean(embResult?.cacheHit)}`
    );

    const finalBatch = writeBatch(db);
    finalBatch.set(doc(db, 'recognition_tasks', taskId), stripUndefined(succeededTask));
    finalBatch.set(doc(db, 'items', itemId), stripUndefined(updatedItem));
    finalBatch.set(doc(db, 'audit_logs', auditEntry.id), stripUndefined(auditEntry));
    await finalBatch.commit();

    params.onTaskStatusChange?.(succeededTask.status, succeededTask);

    return {
      item: updatedItem,
      task: succeededTask,
      cacheHit: Boolean(embResult?.cacheHit),
      embedding: embResult?.embedding,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const failedTask: RecognitionTask = {
      ...runningTask,
      status: 'failed',
      errorMessage: errMsg.slice(0, 450),
      latencyMs: Math.round(performance.now() - tStart),
      updatedAt: new Date().toISOString(),
    };
    try {
      const failBatch = writeBatch(db);
      failBatch.set(doc(db, 'recognition_tasks', taskId), stripUndefined(failedTask));
      failBatch.set(
        doc(db, 'items', itemId),
        stripUndefined({
          ...initialItem,
          recognitionStatus: 'failed',
          updatedAt: failedTask.updatedAt,
        })
      );
      await failBatch.commit();
    } catch (fsErr) {
      handleFirestoreError(fsErr, OperationType.UPDATE, `recognition_tasks/${taskId}`);
    }
    params.onTaskStatusChange?.('failed', failedTask);
    throw new Error(`发布处理异常：${errMsg}`);
  }
}

export async function retryRecognitionTask(
  task: RecognitionTask,
  item: LostFoundItem,
  actor: UserProfile
): Promise<RecognitionTask> {
  await ensureAnonymousOrActiveSession();
  const nextRetry = (task.retryCount || 0) + 1;
  const runningTask: RecognitionTask = {
    ...task,
    status: 'running',
    retryCount: nextRetry,
    errorMessage: '',
    updatedAt: new Date().toISOString(),
  };
  try {
    await setDoc(doc(db, 'recognition_tasks', task.id), stripUndefined(runningTask));
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `recognition_tasks/${task.id}`);
  }

  const t0 = performance.now();
  try {
    const [resp, embResult] = await Promise.all([
      fetch(`${API_BASE}/api/tasks/recognize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          taskId: task.id,
          itemId: item.id,
          idempotencyKey: `${task.idempotencyKey}_retry_${nextRetry}`,
          imageUrl: item.imageUrl,
          title: item.title,
          description: item.description,
          userCategoryHint: item.campusCategory,
        }),
      }),
      item.imageUrl || item.imageSha256
        ? getOrEncodeCachedEmbedding({
            sha256: item.imageSha256 || `sha256_item_${item.id}`,
            itemId: item.id,
            imageUrl: item.imageUrl,
            title: item.title,
            description: item.description,
            categoryHint: item.campusCategory,
            colorHint: item.color || '',
          })
        : Promise.resolve(null),
    ]);

    if (!resp.ok) {
      const errBody = await resp.json().catch(() => ({}));
      throw new Error(errBody.error || `识别服务返回状态码 ${resp.status}`);
    }

    const data = await resp.json();
    const succeeded: RecognitionTask = {
      ...runningTask,
      status: 'succeeded',
      modelVersion: data.modelVersion || RECOGNITION_MODEL_VERSION,
      recognitionSource: data.recognitionSource || 'model',
      isFallback: Boolean(data.isFallback),
      fallbackReason: data.fallbackReason ? String(data.fallbackReason).slice(0, 480) : undefined,
      errorMessage: data.fallbackReason ? String(data.fallbackReason).slice(0, 480) : undefined,
      rawModelClass: data.rawModelClass || item.rawModelClass || 'unknown',
      mappedCampusCategory: data.mappedCampusCategory || item.campusCategory,
      confidence: typeof data.confidence === 'number' ? data.confidence : 0,
      bbox:
        Array.isArray(data.bbox) && data.bbox.length === 4
          ? (data.bbox.slice(0, 4) as [number, number, number, number])
          : [0, 0, 0, 0],
      detectedObjects: Array.isArray(data.detectedObjects)
        ? data.detectedObjects.slice(0, 10)
        : undefined,
      visualDescription: data.visualDescription
        ? String(data.visualDescription).slice(0, 500)
        : undefined,
      cacheHit: embResult ? embResult.cacheHit : task.cacheHit,
      embeddingId: embResult ? embResult.embedding.id : item.embeddingId,
      latencyMs: Math.round(data.latencyMs || performance.now() - t0),
      updatedAt: new Date().toISOString(),
    };

    await setDoc(doc(db, 'recognition_tasks', task.id), stripUndefined(succeeded));
    await setDoc(
      doc(db, 'items', item.id),
      stripUndefined({
        ...item,
        rawModelClass: succeeded.rawModelClass,
        campusCategory: succeeded.mappedCampusCategory || item.campusCategory,
        embeddingId: succeeded.embeddingId || item.embeddingId,
        recognitionStatus: 'succeeded',
        modelVersion: succeeded.modelVersion,
        recognitionSource: succeeded.recognitionSource,
        isFallback: succeeded.isFallback,
        fallbackReason: succeeded.fallbackReason,
        confidence: succeeded.confidence,
        bbox: succeeded.bbox,
        detectedObjects: succeeded.detectedObjects,
        visualDescription: succeeded.visualDescription,
        latencyMs: succeeded.latencyMs,
        updatedAt: succeeded.updatedAt,
      })
    );
    await recordAuditLog(
      actor,
      'TASK_MANUAL_RETRY',
      task.id,
      `管理员手动重试识别任务 [${task.id}] (第 ${nextRetry} 次重试) 成功，耗时 ${succeeded.latencyMs}ms。`
    );
    return succeeded;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const failedTask: RecognitionTask = {
      ...runningTask,
      status: 'failed',
      errorMessage: errMsg.slice(0, 450),
      latencyMs: Math.round(performance.now() - t0),
      updatedAt: new Date().toISOString(),
    };
    await setDoc(doc(db, 'recognition_tasks', task.id), stripUndefined(failedTask));
    await updateDoc(doc(db, 'items', item.id), {
      recognitionStatus: 'failed',
      updatedAt: failedTask.updatedAt,
    });
    return failedTask;
  }
}

export async function runAndPersistMatchesForItem(
  targetItem: LostFoundItem,
  allItems: LostFoundItem[],
  allEmbeddings: ImageEmbedding[],
  existingMatches: MatchRecord[],
  config: MatchingWeightsConfig = DEFAULT_MATCHING_CONFIG
): Promise<{
  updatedMatches: MatchRecord[];
  recallStats: {
    category_family: number;
    text_keyword: number;
    image_vector: number;
    union_deduped: number;
    scannedEmbeddingCount: number;
  };
}> {
  await ensureAnonymousOrActiveSession();
  if (targetItem.status === 'delisted' || targetItem.status === 'returned') {
    return {
      updatedMatches: [],
      recallStats: {
        category_family: 0,
        text_keyword: 0,
        image_vector: 0,
        union_deduped: 0,
        scannedEmbeddingCount: 0,
      },
    };
  }
  const combinedItems = [
    targetItem,
    ...allItems.filter((it) => it.id !== targetItem.id),
  ];
  const oppositeItems = combinedItems.filter(
    (it) =>
      it.type !== targetItem.type &&
      it.status !== 'delisted' &&
      it.status !== 'returned'
  );
  const embByItemId = new Map<string, ImageEmbedding>();
  const embById = new Map<string, ImageEmbedding>(allEmbeddings.map((e) => [e.id, e]));
  const embBySha = new Map<string, ImageEmbedding>(
    allEmbeddings.filter((e) => Boolean(e.sha256)).map((e) => [e.sha256, e])
  );
  const embByDirectItemId = new Map<string, ImageEmbedding>(
    allEmbeddings.filter((e) => Boolean(e.itemId)).map((e) => [e.itemId!, e])
  );

  for (const it of combinedItems) {
    let resolved: ImageEmbedding | undefined;
    if (it.embeddingId && embById.has(it.embeddingId)) {
      resolved = embById.get(it.embeddingId);
    } else if (embByDirectItemId.has(it.id)) {
      resolved = embByDirectItemId.get(it.id);
    } else if (it.imageSha256 && embBySha.has(it.imageSha256)) {
      resolved = embBySha.get(it.imageSha256);
    } else if (it.imageSha256) {
      const detId = getDeterministicEmbeddingId(it.imageSha256, EMBEDDING_MODEL_VERSION);
      if (embById.has(detId)) {
        resolved = embById.get(detId);
      }
    }
    if (resolved) {
      embByItemId.set(it.id, resolved);
    }
  }

  // Fallback direct Firestore lookup if targetItem's newly created embedding was not yet in allEmbeddings snapshot
  if (!embByItemId.has(targetItem.id)) {
    const candidateEmbId =
      targetItem.embeddingId ||
      (targetItem.imageSha256
        ? getDeterministicEmbeddingId(targetItem.imageSha256, EMBEDDING_MODEL_VERSION)
        : '');
    if (candidateEmbId) {
      try {
        const directEmbSnap = await getDoc(doc(db, 'image_embeddings', candidateEmbId));
        if (directEmbSnap.exists()) {
          const directEmb = directEmbSnap.data() as ImageEmbedding;
          embByItemId.set(targetItem.id, directEmb);
        }
      } catch {
        // Proceed if lookup fails
      }
    }
  }

  const recallResult = executeThreeWayRecallAndRerank(
    targetItem,
    oppositeItems,
    embByItemId,
    config,
    'three_way_rerank'
  );

  const itemsById = new Map<string, LostFoundItem>(combinedItems.map((it) => [it.id, it]));
  const existingById = new Map(existingMatches.map((m) => [m.id, m]));
  const now = new Date().toISOString();
  const persisted: MatchRecord[] = [];
  const persistedIds = new Set<string>();
  const minThreshold = config.decisionThreshold; // 58.0

  // [B1] Persist ONLY pairs with totalScore >= 58.0 (decisionThreshold), and purge any sub-threshold or stale match docs for targetItem
  const qualifiedMatches = recallResult.matches.filter((ev) => ev.totalScore >= minThreshold);

  try {
    const batch = writeBatch(db);
    for (const ev of qualifiedMatches) {
      const matchId = getDeterministicMatchId(ev.lostItemId, ev.foundItemId);
      const prev = existingById.get(matchId);
      const preservedStatus = prev ? prev.status : 'candidate';
      const createdAt = prev ? prev.createdAt : now;

      const record: MatchRecord = {
        id: matchId,
        lostItemId: ev.lostItemId,
        foundItemId: ev.foundItemId,
        totalScore: ev.totalScore,
        ruleScore7D: ev.ruleScore7D,
        imageSimilarity: ev.imageSimilarity,
        conflictPenalty: ev.conflictPenalty,
        dimensionScores: ev.dimensionScores,
        recallSources: ev.recallSources,
        conflictReasons: ev.conflictReasons,
        explanationSummary: ev.explanationSummary,
        algorithmVersion: ALGORITHM_VERSION,
        status: preservedStatus,
        createdAt,
        updatedAt: now,
      };
      batch.set(doc(db, 'matches', matchId), stripUndefined(record));
      persisted.push(record);
      persistedIds.add(matchId);

      // P1-3: Persist bilateral match notifications in Firestore for BOTH participants when a new match is discovered
      if (!prev) {
        const lostItem = itemsById.get(ev.lostItemId);
        const foundItem = itemsById.get(ev.foundItemId);
        if (
          lostItem &&
          foundItem &&
          lostItem.ownerUid &&
          foundItem.ownerUid &&
          lostItem.ownerUid !== foundItem.ownerUid
        ) {
          const cleanLostOwnerName =
            (lostItem.ownerName || '失主同学').replace(/\s*\(.*?\)/g, '').slice(0, 80) || '失主同学';
          const cleanFoundOwnerName =
            (foundItem.ownerName || '拾主同学').replace(/\s*\(.*?\)/g, '').slice(0, 80) || '拾主同学';

          const notifyLostId = `msg_match_${matchId}_lost`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
          const notifyFoundId = `msg_match_${matchId}_found`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);

          const msgToLostOwner: MessageRecord = {
            id: notifyLostId,
            itemId: lostItem.id,
            itemTitle: lostItem.title.slice(0, 150),
            senderUid: foundItem.ownerUid,
            senderName: cleanFoundOwnerName,
            senderRole: 'student',
            receiverUid: lostItem.ownerUid,
            content: `【系统匹配提醒】您的失物《${lostItem.title}》与拾物《${foundItem.title}》多模态匹配度达 ${ev.totalScore.toFixed(0)}%，请点击核对并联系对方同学。`.slice(
              0,
              950
            ),
            createdAt: now,
          };

          const msgToFoundOwner: MessageRecord = {
            id: notifyFoundId,
            itemId: foundItem.id,
            itemTitle: foundItem.title.slice(0, 150),
            senderUid: lostItem.ownerUid,
            senderName: cleanLostOwnerName,
            senderRole: 'student',
            receiverUid: foundItem.ownerUid,
            content: `【系统匹配提醒】您的拾物《${foundItem.title}》与失物《${lostItem.title}》多模态匹配度达 ${ev.totalScore.toFixed(0)}%，请点击核对并联系对方同学。`.slice(
              0,
              950
            ),
            createdAt: now,
          };

          batch.set(doc(db, 'messages', notifyLostId), stripUndefined(msgToLostOwner));
          batch.set(doc(db, 'messages', notifyFoundId), stripUndefined(msgToFoundOwner));
        }
      }
    }

    for (const oldMatch of existingMatches) {
      const involvesTarget =
        oldMatch.lostItemId === targetItem.id || oldMatch.foundItemId === targetItem.id;
      if (involvesTarget && (!persistedIds.has(oldMatch.id) || oldMatch.totalScore < minThreshold)) {
        batch.delete(doc(db, 'matches', oldMatch.id));
      }
    }

    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'matches');
  }

  return {
    updatedMatches: persisted,
    recallStats: {
      ...recallResult.recallChannelCounts,
      scannedEmbeddingCount: recallResult.scannedEmbeddingCount,
    },
  };
}

export async function updateMatchStatusWithFeedback(
  match: MatchRecord,
  action: 'confirm' | 'exclude' | 'restore',
  reason: string,
  actor: UserProfile
): Promise<void> {
  await ensureAnonymousOrActiveSession();
  const newStatus: MatchRecord['status'] =
    action === 'confirm' ? 'confirmed' : action === 'exclude' ? 'excluded' : 'candidate';
  const now = new Date().toISOString();
  const feedbackId = `fb_${match.id}_${Date.now()}`;

  const updatedMatch: MatchRecord = {
    ...match,
    status: newStatus,
    updatedAt: now,
  };
  const feedback: MatchFeedback = {
    id: feedbackId,
    matchId: match.id,
    itemId: match.lostItemId,
    userUid: actor.uid,
    userName: actor.displayName,
    action,
    reason: reason.slice(0, 400),
    createdAt: now,
  };

  try {
    await setDoc(doc(db, 'matches', match.id), stripUndefined(updatedMatch));
    await setDoc(doc(db, 'match_feedback', feedbackId), stripUndefined(feedback));
    await recordAuditLog(
      actor,
      `MATCH_${action.toUpperCase()}`,
      match.id,
      `用户对匹配记录 [${match.id}] 执行 ${action} 操作，当前状态=${newStatus}。`
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `matches/${match.id}`);
  }
}

export async function manualCorrectItemCategory(
  item: LostFoundItem,
  newCategory: CampusCategory,
  actor: UserProfile
): Promise<void> {
  await ensureAnonymousOrActiveSession();
  const now = new Date().toISOString();
  const updated: LostFoundItem = {
    ...item,
    campusCategory: newCategory,
    manualCategoryOverride: newCategory,
    updatedAt: now,
  };
  const feedbackId = `fb_cat_${item.id}_${Date.now()}`;
  const feedback: MatchFeedback = {
    id: feedbackId,
    matchId: `item_override_${item.id}`,
    itemId: item.id,
    userUid: actor.uid,
    userName: actor.displayName,
    action: 'correct_category',
    correctedCategory: newCategory,
    reason: `人工将物品类别从 [${item.campusCategory}] 修正为 [${newCategory}]`,
    createdAt: now,
  };

  try {
    await setDoc(doc(db, 'items', item.id), stripUndefined(updated));
    await setDoc(doc(db, 'match_feedback', feedbackId), stripUndefined(feedback));
    await recordAuditLog(
      actor,
      'CATEGORY_MANUAL_OVERRIDE',
      item.id,
      `人工纠错物品 [${item.title}] 类别：${item.campusCategory} -> ${newCategory}`
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `items/${item.id}`);
  }
}

/**
 * Admin-only action (restricted to shx614519@gmail.com):
 * Sets item status to 'delisted', removes its candidate match records so it never appears
 * as a match candidate or counts toward active items, and records an ITEM_DELIST audit log entry
 * containing item id, actor, and timestamp.
 */
export async function delistItemByAdmin(
  item: LostFoundItem,
  adminActor: UserProfile,
  existingMatches: MatchRecord[] = []
): Promise<void> {
  await ensureAnonymousOrActiveSession();
  const isWhitelistedAdmin =
    adminActor.role === 'admin' &&
    adminActor.email.toLowerCase() === ADMIN_WHITELIST_EMAIL.toLowerCase();
  if (!isWhitelistedAdmin) {
    throw new Error(`权限不足：仅管理员白名单账号 (${ADMIN_WHITELIST_EMAIL}) 可执行物品下架操作`);
  }

  const now = new Date().toISOString();
  const updatedItem: LostFoundItem = {
    ...item,
    status: 'delisted',
    updatedAt: now,
  };

  try {
    const batch = writeBatch(db);
    batch.set(doc(db, 'items', item.id), stripUndefined(updatedItem));

    // Remove any match candidates involving this delisted item
    const matchesToRemove = existingMatches.filter(
      (m) => m.lostItemId === item.id || m.foundItemId === item.id
    );
    for (const m of matchesToRemove) {
      batch.delete(doc(db, 'matches', m.id));
    }
    await batch.commit();

    await recordAuditLog(
      adminActor,
      'ITEM_DELIST',
      item.id,
      `管理员 [${adminActor.email}] 于 ${now} 下架物品 [ID=${item.id}，标题=${item.title}]，状态已设为 delisted 并移出大厅检索与匹配候选池。`
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `items/${item.id}`);
  }
}

export async function createClaimRequest(params: {
  item: LostFoundItem;
  matchId?: string;
  verificationAnswer: string;
  handoverMode?: HandoverMode;
  meetingNote?: string;
  actor: UserProfile;
}): Promise<ClaimRecord> {
  await ensureAnonymousOrActiveSession();
  // [G5] Forbid claiming one's own post or claiming non-claimable items
  if (params.item.ownerUid === params.actor.uid) {
    throw new Error('不能对本人发布的帖子提交认领或归还申请');
  }
  if (
    params.item.status === 'delisted' ||
    params.item.status === 'returned' ||
    params.item.status === 'handover'
  ) {
    throw new Error('该物品当前状态不支持发起新的核验申请');
  }

  const cleanAnswer = params.verificationAnswer.trim().slice(0, 480);
  if (!cleanAnswer) {
    throw new Error('请填写物品细节特征回答');
  }

  const now = new Date().toISOString();
  const claimId = `claim_${params.item.id}_${params.actor.uid}`;

  // [P1-3] Prevent overwriting an already pending/approved/completed claim; allow resubmission ONLY when status === 'rejected'
  let existingClaim: ClaimRecord | null = null;
  try {
    const existingSnap = await getDoc(doc(db, 'claims', claimId));
    if (existingSnap.exists()) {
      existingClaim = existingSnap.data() as ClaimRecord;
      if (existingClaim.status === 'pending_review' || existingClaim.status === 'approved_handover') {
        throw new Error('您已提交过该物品的认领或归还记录，请在「我的 → 认领进度与交接码」查看进展');
      }
      if (existingClaim.status === 'completed') {
        throw new Error('该物品已完成当面交接归还，无需重复提交');
      }
    }
  } catch (err) {
    if (err instanceof Error && (err.message.includes('已提交过') || err.message.includes('已完成当面交接'))) {
      throw err;
    }
  }

  // [P0-1] Distinguish Found-post claim ('claim_found') vs Lost-post return clue ('return_lost')
  const claimType = params.item.type === 'lost' ? 'return_lost' : 'claim_found';
  const loserUid = claimType === 'return_lost' ? params.item.ownerUid : params.actor.uid;
  const finderUid = claimType === 'claim_found' ? params.item.ownerUid : params.actor.uid;
  const defaultHandoverMode: HandoverMode =
    params.item.ownerUid === 'admin_shx614519' ? 'service_center' : 'self_handover';
  const handoverMode: HandoverMode = params.handoverMode || defaultHandoverMode;
  const cleanMeetingNote = (params.meetingNote || '').trim().slice(0, 200) || undefined;

  const codeNum = Math.floor(100000 + Math.random() * 900000);
  const handoverCode = String(codeNum);
  const qrPayload = handoverCode;

  const claim: ClaimRecord = {
    id: claimId,
    itemId: params.item.id,
    itemTitle: params.item.title,
    matchId: params.matchId || existingClaim?.matchId,
    claimType,
    handoverMode,
    meetingNote: cleanMeetingNote,
    loserUid,
    finderUid,
    claimantUid: params.actor.uid,
    claimantName: params.actor.displayName,
    claimantEmail: params.actor.email,
    verificationQuestion:
      params.item.verificationQuestion || '请描述物品独有特征（如贴纸、尾号、磨损位置）：',
    verificationAnswer: cleanAnswer,
    status: 'pending_review',
    handoverCode,
    qrPayload,
    createdAt: existingClaim ? existingClaim.createdAt : now,
    updatedAt: now,
  };

  try {
    const modeDesc =
      handoverMode === 'service_center'
        ? '寄存服务中心（行政楼 105 室）找老师领取'
        : '双方自行约定当面交接';
    const auditEntry = buildAuditLogEntry(
      params.actor,
      existingClaim ? 'CLAIM_RESUBMIT' : 'CLAIM_SUBMIT',
      claimId,
      `${existingClaim ? '补充特征重新提交' : '提交'}${claimType === 'return_lost' ? '失物归还线索' : '拾物认领申请'} [${params.item.title}]，交付方式：${modeDesc}，等待对方确认。`
    );
    const claimBatch = writeBatch(db);
    claimBatch.set(doc(db, 'claims', claimId), stripUndefined(claim));
    claimBatch.update(doc(db, 'items', params.item.id), {
      status: 'claiming',
      updatedAt: now,
    });
    claimBatch.set(doc(db, 'audit_logs', auditEntry.id), stripUndefined(auditEntry));
    await claimBatch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `claims/${claimId}`);
  }
  return claim;
}

export async function confirmOrRejectClaim(
  claim: ClaimRecord,
  item: LostFoundItem | undefined,
  decision: 'approved_handover' | 'rejected',
  reviewNote: string,
  actor: UserProfile,
  options?: { handoverMode?: HandoverMode; meetingNote?: string }
): Promise<void> {
  await ensureAnonymousOrActiveSession();
  const { claimType, loserUid, finderUid } = resolveClaimRoleActors(claim, item);
  const isAdmin = actor.role === 'admin';
  const isCounterparty =
    actor.uid !== claim.claimantUid &&
    (item?.ownerUid === actor.uid ||
      (claimType === 'return_lost' ? actor.uid === loserUid : actor.uid === finderUid));

  if (!isAdmin && !isCounterparty) {
    throw new Error('权限不足：仅对方同学（帖子发布人）或服务中心老师可确认核验申请');
  }

  const now = new Date().toISOString();
  const cleanReviewer = actor.displayName.replace(/\s*\(.*?\)/g, '');
  const nextHandoverMode: HandoverMode =
    options?.handoverMode ||
    claim.handoverMode ||
    (finderUid === 'admin_shx614519' ? 'service_center' : 'self_handover');
  const nextMeetingNote =
    options?.meetingNote !== undefined
      ? options.meetingNote.trim().slice(0, 200) || undefined
      : claim.meetingNote;

  const updatedClaim: ClaimRecord = {
    ...claim,
    claimType,
    handoverMode: nextHandoverMode,
    meetingNote: nextMeetingNote,
    loserUid,
    finderUid,
    status: decision,
    reviewedBy: cleanReviewer,
    reviewNote: reviewNote.slice(0, 300),
    updatedAt: now,
  };

  try {
    // Inspect all claims on the same item to maintain multi-applicant state consistency ([P1-3])
    const itemClaimsSnap = await getDocs(
      query(collection(db, 'claims'), where('itemId', '==', claim.itemId))
    );
    const otherClaims = itemClaimsSnap.docs
      .map((d) => d.data() as ClaimRecord)
      .filter((c) => c.id !== claim.id);

    const batch = writeBatch(db);
    batch.set(doc(db, 'claims', claim.id), stripUndefined(updatedClaim));

    if (decision === 'approved_handover') {
      // Auto-reject any competing pending_review applications once a candidate enters handover
      for (const oc of otherClaims) {
        if (oc.status === 'pending_review') {
          batch.set(
            doc(db, 'claims', oc.id),
            stripUndefined({
              ...oc,
              status: 'rejected',
              reviewedBy: cleanReviewer,
              reviewNote: '该物品已与其他同学确认特征并进入交接环节。',
              updatedAt: now,
            })
          );
        }
      }
      if (item) {
        batch.update(doc(db, 'items', item.id), {
          status: 'handover',
          updatedAt: now,
        });
      }
    } else if (item) {
      const hasApprovedOther = otherClaims.some((c) => c.status === 'approved_handover');
      const hasPendingOther = otherClaims.some((c) => c.status === 'pending_review');
      const nextItemStatus = hasApprovedOther
        ? 'handover'
        : hasPendingOther
        ? 'claiming'
        : 'matching';
      batch.update(doc(db, 'items', item.id), {
        status: nextItemStatus,
        updatedAt: now,
      });
    }

    await batch.commit();
    const rolePrefix = isCounterparty && !isAdmin ? `对方同学 ${cleanReviewer}` : `服务中心 ${cleanReviewer}`;
    const modeLabel =
      nextHandoverMode === 'service_center' ? '服务中心代管领取' : '双方自行当面交接';
    await recordAuditLog(
      actor,
      decision === 'approved_handover' ? 'CLAIM_APPROVE' : 'CLAIM_REJECT',
      claim.id,
      `${rolePrefix}处理${claimType === 'return_lost' ? '归还线索单' : '认领单'} [${claim.id}]：${
        decision === 'approved_handover' ? `确认通过（${modeLabel}）` : '退回补充特征'
      }。备注：${reviewNote}`
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `claims/${claim.id}`);
  }
}

export const reviewClaimByAdmin = confirmOrRejectClaim;

export async function updateClaimHandoverMode(
  claim: ClaimRecord,
  item: LostFoundItem | undefined,
  nextMode: HandoverMode,
  meetingNote: string | undefined,
  actor: UserProfile
): Promise<void> {
  await ensureAnonymousOrActiveSession();
  if (claim.status === 'completed' || claim.status === 'rejected') {
    throw new Error('当前状态不支持更改交接方式');
  }
  const { loserUid, finderUid } = resolveClaimRoleActors(claim, item);
  const isParticipant =
    actor.role === 'admin' ||
    actor.uid === claim.claimantUid ||
    actor.uid === loserUid ||
    actor.uid === finderUid ||
    actor.uid === item?.ownerUid;
  if (!isParticipant) {
    throw new Error('仅本次认领双方同学或服务中心老师可调整交接方式');
  }

  const now = new Date().toISOString();
  const cleanNote = (meetingNote || '').trim().slice(0, 200);
  const cleanActor = actor.displayName.replace(/\s*\(.*?\)/g, '');
  const autoNote =
    nextMode === 'service_center'
      ? `${cleanActor}已切换为「服务中心代管领取」，拾主放置到行政楼 105 室后，失主凭 6 位交接码找苏老师领取。`
      : `${cleanActor}已切换为「双方自行当面交接」，请私信约定校内碰面时间地点并凭 6 位交接码核销。`;

  try {
    await updateDoc(doc(db, 'claims', claim.id), {
      handoverMode: nextMode,
      meetingNote: cleanNote || (nextMode === 'service_center' ? '行政楼 105 室失物招领服务中心（找苏老师领取）' : '双方私信约定校内地点当面交付'),
      reviewNote: autoNote,
      updatedAt: now,
    });
    await recordAuditLog(
      actor,
      'CLAIM_HANDOVER_MODE_CHANGE',
      claim.id,
      `调整交接方式为：${nextMode === 'service_center' ? '寄存服务中心领取' : '双方自行当面交接'}`
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `claims/${claim.id}`);
  }
}

export async function verifyHandoverCodeAndComplete(
  claim: ClaimRecord,
  _item: LostFoundItem | undefined,
  inputCode: string,
  _actor: UserProfile
): Promise<void> {
  await ensureAnonymousOrActiveSession();
  if (claim.status === 'completed') {
    throw new Error('该交接单已完成核销，无需重复操作');
  }
  const cleanCode = String(inputCode || '').trim();
  if (!cleanCode) {
    throw new Error('请输入 6 位交接核验码');
  }

  const authHeaders = await getCampusAuthHeaders();
  const resp = await fetch(`${API_BASE}/api/claims/verify-handover`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    credentials: 'include',
    body: JSON.stringify({
      claimId: claim.id,
      inputCode: cleanCode,
    }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || `交接核验失败（状态码 ${resp.status}）`);
  }
}

export async function submitHandoverMutualReview(params: {
  claim: ClaimRecord;
  item?: LostFoundItem;
  rating: '好评' | '中评' | '差评';
  content: string;
  actor: UserProfile;
}): Promise<void> {
  await ensureAnonymousOrActiveSession();
  if (params.claim.status !== 'completed') {
    throw new Error('仅已完成当面交接归还的记录可提交互评');
  }
  const { loserUid, finderUid } = resolveClaimRoleActors(params.claim, params.item);
  const isLoser = Boolean(loserUid && params.actor.uid === loserUid);
  const isFinder = Boolean(finderUid && params.actor.uid === finderUid);
  if (!isLoser && !isFinder) {
    throw new Error('仅本次交接的失主或拾主双方可进行互评');
  }
  const targetUid = isLoser ? finderUid : loserUid;
  if (!targetUid || targetUid === params.actor.uid) {
    throw new Error('未找到有效的互评对象');
  }
  const alreadyReviewed = Array.isArray(params.claim.reviewedParticipantUids)
    ? params.claim.reviewedParticipantUids
    : [];
  if (alreadyReviewed.includes(params.actor.uid)) {
    throw new Error('您已完成本次交接的评价，请勿重复提交');
  }

  const cleanContent = params.content.trim().slice(0, 300);
  if (!cleanContent) {
    throw new Error('请填写评价内容');
  }

  const now = new Date().toISOString();
  const targetSnap = await getDoc(doc(db, 'users', targetUid));
  if (!targetSnap.exists()) {
    throw new Error('未找到对方账户资料');
  }
  const targetProfile = targetSnap.data() as UserProfile;
  const newReview: UserReviewRecord = {
    id: `rev_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    reviewerName: params.actor.displayName.replace(/\s*\(.*?\)/g, '').slice(0, 50) || '热心同学',
    roleTag: isLoser ? '失主评价' : '拾主评价',
    rating: params.rating,
    content: cleanContent,
    itemTitle: (params.claim.itemTitle || params.item?.title || '校园失物招领物品').slice(0, 120),
    createdAt: now,
  };
  const prevReviews = Array.isArray(targetProfile.reviews) ? targetProfile.reviews : [];
  const nextReviews = [newReview, ...prevReviews].slice(0, 40);
  const nextReviewedUids = Array.from(new Set([...alreadyReviewed, params.actor.uid])).slice(0, 5);

  try {
    await updateDoc(doc(db, 'users', targetUid), {
      reviews: nextReviews,
      updatedAt: now,
    });
    await updateDoc(doc(db, 'claims', params.claim.id), {
      reviewedParticipantUids: nextReviewedUids,
      updatedAt: now,
    });
    await recordAuditLog(
      params.actor,
      'HANDOVER_MUTUAL_REVIEW',
      params.claim.id,
      `交接互评：${params.actor.displayName} 对 [${targetProfile.displayName}] 提交 ${params.rating}（${newReview.roleTag}）`
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `claims/${params.claim.id}`);
  }
}

export async function sendInSiteMessage(params: {
  itemId: string;
  itemTitle?: string;
  content: string;
  actor: UserProfile;
  receiverUid?: string;
}): Promise<MessageRecord> {
  await ensureAnonymousOrActiveSession();
  const now = new Date().toISOString();
  const msgId = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const cleanSenderName = params.actor.displayName.replace(/\s*\(.*?\)/g, '');
  const msg: MessageRecord = {
    id: msgId,
    itemId: params.itemId,
    itemTitle: params.itemTitle?.slice(0, 150),
    senderUid: params.actor.uid,
    senderName: cleanSenderName,
    senderRole: params.actor.role,
    receiverUid: params.receiverUid || 'admin_shx614519',
    content: params.content.trim().slice(0, 950),
    createdAt: now,
  };

  try {
    await setDoc(doc(db, 'messages', msgId), stripUndefined(msg));
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `messages/${msgId}`);
  }
  return msg;
}
