/**
 * Tab 3 (+ Button): Unified Publish & Smart Matching Flow (参考闲鱼底部「+」号发帖与智能匹配一体化设计)
 * - Step 0 (Entry Chooser): Pops up two clean option cards ("我东西丢了" / "我捡到东西了") modeled after Xianyu's publish sheet.
 * - Step 1 (Formal Publish & Match Form):
 *   - Formal production copy only (no demo presets, no technical jargon).
 *   - Single "上传图片" button; clicking it prompts the user to choose "从图库上传" or "打开摄像机拍照".
 * - Step 2 (Match Results & Direct Publish):
 *   - Automatically compares against existing Found/Lost posts; if no match fits, 1-click publishes the post.
 */

import React, { useEffect, useRef, useState } from 'react';
import {
  Upload,
  Search,
  CheckCircle2,
  MapPin,
  MessageCircle,
  Loader2,
  AlertTriangle,
  Camera,
  Image as ImageIcon,
  ChevronLeft,
  X,
  FilePlus2,
  HandHeart,
  ScanSearch,
} from 'lucide-react';
import { doc, getDoc } from 'firebase/firestore';
import {
  CAMPUS_CATEGORIES,
  CAMPUS_LOCATION_AREAS,
  CampusCategory,
  CampusLocationArea,
  composeCampusLocation,
  DEFAULT_MATCHING_CONFIG,
  DetectedObjectBox,
  EMBEDDING_MODEL_VERSION,
  getDeterministicEmbeddingId,
  ImageEmbedding,
  LostFoundItem,
  MatchRecord,
  UserProfile,
} from '../types/models';
import { db, processImageExifAndSha256, uploadCleanedImageToStorage } from '../lib/firebase';
import {
  ensureClientEmbeddingsLoaded,
  getCachedClientEmbeddings,
  getOrEncodeCachedEmbedding,
  publishItemWithRecognitionWorkflow,
  runAndPersistMatchesForItem,
} from '../services/firestoreService';
import { executeThreeWayRecallAndRerank } from '../services/matchingEngine';
import { ResilientItemImage } from './QrCodeSvg';
import type { AgentPublishDraft } from './AiAgentDrawer';

type EvaluatedCandidate = ReturnType<typeof executeThreeWayRecallAndRerank>['matches'][number];

interface PrewarmAiEntry {
  sha256: string;
  promise: Promise<{
    recogData: Record<string, any> | null;
    embResult: { embedding: ImageEmbedding; cacheHit: boolean } | null;
  }>;
  recogData: Record<string, any> | null;
  embResult: { embedding: ImageEmbedding; cacheHit: boolean } | null;
}

interface PrewarmUploadEntry {
  sha256: string;
  itemId: string;
  promise: Promise<{ imageUrl: string; storagePath: string }>;
}

interface SmartMatchWizardViewProps {
  items: LostFoundItem[];
  embeddings: ImageEmbedding[];
  matches: MatchRecord[];
  currentUser: UserProfile;
  onDataMutated: () => Promise<void>;
  onOpenChatForItem: (itemId: string) => void;
  onOpenItemDetail: (item: LostFoundItem) => void;
  onPublishedNewItem: (item: LostFoundItem) => void;
  onClosePublishTab?: () => void;
  initialDraft?: AgentPublishDraft | null;
  onDraftConsumed?: () => void;
}

function getCurrentLocalDateTimeValue(): string {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 16);
}

function mergeEmbeddingLists(a: ImageEmbedding[], b: ImageEmbedding[]): ImageEmbedding[] {
  if (b.length === 0) return a;
  if (a.length === 0) return b;
  const map = new Map<string, ImageEmbedding>();
  for (const emb of b) map.set(emb.id, emb);
  for (const emb of a) map.set(emb.id, emb);
  return Array.from(map.values());
}

export const SmartMatchWizardView: React.FC<SmartMatchWizardViewProps> = ({
  items,
  embeddings,
  matches,
  currentUser,
  onDataMutated,
  onOpenChatForItem,
  onOpenItemDetail,
  onPublishedNewItem,
  onClosePublishTab,
  initialDraft,
  onDraftConsumed,
}) => {
  // Step 0: Xianyu-style two-option chooser ('chooser' | 'form')
  const [stepMode, setStepMode] = useState<'chooser' | 'form'>('chooser');
  const [roleMode, setRoleMode] = useState<'lost' | 'found'>('lost');

  // Formal form fields
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [campusCategory, setCampusCategory] = useState<CampusCategory>('数码电子');
  const [userManuallySelectedCategory, setUserManuallySelectedCategory] = useState(false);
  const [color, setColor] = useState('');
  const [brand, setBrand] = useState('');
  const [rewardAmount, setRewardAmount] = useState<number>(0);
  const [locationArea, setLocationArea] = useState<CampusLocationArea>('图书馆');
  const [locationDetail, setLocationDetail] = useState('');
  const [eventTime, setEventTime] = useState<string>(() => getCurrentLocalDateTimeValue());
  const [verificationQuestion, setVerificationQuestion] = useState('');
  const availableWalletBalance =
    typeof currentUser.walletBalance === 'number' ? currentUser.walletBalance : 85;

  // Image state & single-button Upload/Camera Action Sheet
  const [previewUrl, setPreviewUrl] = useState<string>('');
  const [base64Image, setBase64Image] = useState<string>('');
  const [mimeType, setMimeType] = useState<string>('image/jpeg');
  const [imageSha256, setImageSha256] = useState<string>('');
  const [cleanBlob, setCleanBlob] = useState<Blob | null>(null);
  const [showImageSourcePrompt, setShowImageSourcePrompt] = useState(false);
  const [isCameraModalOpen, setIsCameraModalOpen] = useState(false);

  // Live zero-shot visual object detection state
  const [recognizingImage, setRecognizingImage] = useState(false);
  const [detectedBoxes, setDetectedBoxes] = useState<DetectedObjectBox[]>([]);
  const [activeBoxIndex, setActiveBoxIndex] = useState<number>(0);
  const [visualDescription, setVisualDescription] = useState<string>('');
  const [suggestedTitle, setSuggestedTitle] = useState<string>('');

  const galleryInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  // Background pre-warming caches for 0ms match & publish on image upload
  const prewarmAiRef = useRef<PrewarmAiEntry | null>(null);
  const prewarmUploadRef = useRef<PrewarmUploadEntry | null>(null);

  // Matching & publishing state
  const [matchingNow, setMatchingNow] = useState(false);
  const [publishingNow, setPublishingNow] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [candidateResults, setCandidateResults] = useState<
    Array<{ evalResult: EvaluatedCandidate; targetItem: LostFoundItem }>
  >([]);
  const [publishedSuccessItem, setPublishedSuccessItem] = useState<LostFoundItem | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [draftItemId, setDraftItemId] = useState<string>(() => `item_lost_${Date.now()}`);

  // Pre-load candidate 3072D embeddings in background as soon as wizard opens
  useEffect(() => {
    void ensureClientEmbeddingsLoaded();
  }, []);

  useEffect(() => {
    if (!initialDraft) return;
    setRoleMode(initialDraft.type === 'found' ? 'found' : 'lost');
    setStepMode('form');
    setTitle(initialDraft.title || '');
    setDescription(initialDraft.description || '');
    if (initialDraft.campusCategory && initialDraft.campusCategory !== 'unknown') {
      setCampusCategory(initialDraft.campusCategory);
      setUserManuallySelectedCategory(true);
    }
    setColor(initialDraft.color || '');
    setBrand(initialDraft.brand || '');
    const validArea = CAMPUS_LOCATION_AREAS.includes(initialDraft.locationArea as CampusLocationArea)
      ? (initialDraft.locationArea as CampusLocationArea)
      : '其他';
    setLocationArea(validArea);
    setLocationDetail(initialDraft.locationDetail || '');
    setRewardAmount(
      initialDraft.type === 'lost' ? Math.max(0, Number(initialDraft.rewardAmount || 0)) : 0
    );
    setVerificationQuestion(initialDraft.verificationQuestion || '');
    setEventTime(getCurrentLocalDateTimeValue());
    setHasSearched(false);
    setCandidateResults([]);
    setPublishedSuccessItem(null);
    setErrorMsg(null);
    setDraftItemId(`item_${initialDraft.type === 'found' ? 'found' : 'lost'}_${Date.now()}`);
    onDraftConsumed?.();
  }, [initialDraft, onDraftConsumed]);

  const applyDetectedObjectToForm = (box: DetectedObjectBox, forceReplaceText = false) => {
    if (box.campusCategory && box.campusCategory !== 'unknown') {
      setCampusCategory(box.campusCategory);
    }
    if (box.color && box.color !== '未知' && (forceReplaceText || !color.trim())) {
      setColor(box.color);
    }
    if (box.brand && (forceReplaceText || !brand.trim())) {
      setBrand(box.brand);
    }
    if (box.label && (forceReplaceText || !title.trim())) {
      setTitle(box.label);
    }
  };

  const applyRecognitionPayloadToForm = (
    recogData: Record<string, any> | null,
    hasVisual: boolean,
    currentTitle: string,
    currentDesc: string
  ) => {
    if (!recogData) return;
    const mapped: CampusCategory | undefined = recogData?.mappedCampusCategory;
    if (mapped && mapped !== 'unknown' && !userManuallySelectedCategory) {
      setCampusCategory((prev) => (userManuallySelectedCategory ? prev : mapped));
    }
    if (recogData?.color && recogData.color !== '未知') {
      setColor((prev) => (prev.trim() ? prev : recogData.color));
    }
    if (recogData?.brand) {
      setBrand((prev) => (prev.trim() ? prev : recogData.brand));
    }

    if (hasVisual) {
      const boxes: DetectedObjectBox[] = Array.isArray(recogData?.detectedObjects)
        ? recogData.detectedObjects
        : Array.isArray(recogData?.bbox) &&
          recogData.bbox.length === 4 &&
          recogData.bbox[2] > recogData.bbox[0] &&
          recogData.bbox[3] > recogData.bbox[1]
        ? [
            {
              label:
                recogData.labelZh ||
                recogData.suggestedTitle ||
                recogData.rawModelClass ||
                '识别物品',
              rawModelClass: recogData.rawModelClass || 'object',
              campusCategory: mapped || 'unknown',
              confidence: typeof recogData.confidence === 'number' ? recogData.confidence : 0.8,
              bbox: recogData.bbox as [number, number, number, number],
              color: recogData.color || undefined,
              brand: recogData.brand || undefined,
            },
          ]
        : [];
      setDetectedBoxes(boxes);
      setActiveBoxIndex(0);

      const nextSuggestedTitle = String(
        recogData?.suggestedTitle || recogData?.labelZh || ''
      ).trim();
      const nextVisualDesc = String(recogData?.visualDescription || '').trim();
      setSuggestedTitle(nextSuggestedTitle);
      setVisualDescription(nextVisualDesc);

      if (!currentTitle && nextSuggestedTitle) {
        setTitle((prev) => (prev.trim() ? prev : nextSuggestedTitle));
      }
      if (!currentDesc && nextVisualDesc) {
        setDescription((prev) => (prev.trim() ? prev : nextVisualDesc));
      }
    }
  };

  const runQuickCategoryRecognition = async (opts: {
    b64?: string;
    mType?: string;
    imgUrl?: string;
    titleText?: string;
    descText?: string;
  }) => {
    const b64 = opts.b64 !== undefined ? opts.b64 : base64Image;
    const mType = opts.mType !== undefined ? opts.mType : mimeType;
    const imgUrl = opts.imgUrl !== undefined ? opts.imgUrl : previewUrl;
    const titleText = (opts.titleText !== undefined ? opts.titleText : title).trim();
    const descText = (opts.descText !== undefined ? opts.descText : description).trim();
    const hasVisual = Boolean(b64 || imgUrl);
    if (!hasVisual && !titleText && !descText) return;

    // Skip redundant text-blur recognition when visual pre-warming for the uploaded image already ran
    if (!opts.b64 && hasVisual && imageSha256 && prewarmAiRef.current?.sha256 === imageSha256) {
      return;
    }

    if (hasVisual) {
      setRecognizingImage(true);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 14000);
    try {
      const resp = await fetch('/api/tasks/recognize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          taskId: `task_auto_${Date.now()}`,
          itemId: draftItemId,
          idempotencyKey: `idem_auto_${imageSha256 || draftItemId}_${titleText.slice(0, 16)}_${hasVisual ? 'img' : 'txt'}`,
          base64Image: b64 || undefined,
          mimeType: mType,
          imageUrl: imgUrl || undefined,
          title: titleText,
          description: descText,
        }),
      });
      if (!resp.ok) return;
      const recogData = await resp.json();
      applyRecognitionPayloadToForm(recogData, hasVisual, titleText, descText);
    } catch {
      // Non-blocking quick recognition
    } finally {
      clearTimeout(timer);
      if (hasVisual) {
        setRecognizingImage(false);
      }
    }
  };

  /**
   * Immediately kicks off Cloud Storage upload + Gemini vision recognition + 3072D embedding
   * concurrently in the background the moment an image is picked or photographed.
   */
  const startParallelImagePrewarm = (processed: {
    sha256: string;
    dataUrl: string;
    base64Data: string;
    mimeType: string;
    cleanBlob: Blob;
  }) => {
    const activeItemId = draftItemId || `item_${roleMode}_${Date.now()}`;
    if (!draftItemId) {
      setDraftItemId(activeItemId);
    }

    // 1. Background Cloud Storage upload while user fills out form fields
    const uploadPromise = uploadCleanedImageToStorage(
      activeItemId,
      processed.sha256,
      processed.cleanBlob,
      processed.dataUrl
    );
    prewarmUploadRef.current = {
      sha256: processed.sha256,
      itemId: activeItemId,
      promise: uploadPromise,
    };

    // 2. Parallel Vision Recognition + 3072D Embedding encoding
    setRecognizingImage(true);
    const titleSnap = title.trim();
    const descSnap = description.trim();
    const categorySnap = campusCategory;
    const colorSnap = color.trim() || '未知';

    const recogPromise = (async (): Promise<Record<string, any> | null> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 14000);
      try {
        const resp = await fetch('/api/tasks/recognize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            taskId: `task_prewarm_${processed.sha256.slice(0, 12)}`,
            itemId: activeItemId,
            idempotencyKey: `idem_img_${processed.sha256}`,
            base64Image: processed.base64Data,
            mimeType: processed.mimeType,
            title: titleSnap,
            description: descSnap,
          }),
        });
        if (!resp.ok) return null;
        const data = await resp.json();
        if (prewarmAiRef.current?.sha256 === processed.sha256) {
          prewarmAiRef.current.recogData = data;
          applyRecognitionPayloadToForm(data, true, titleSnap, descSnap);
        }
        return data;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
        if (prewarmAiRef.current?.sha256 === processed.sha256) {
          setRecognizingImage(false);
        }
      }
    })();

    const embPromise = getOrEncodeCachedEmbedding({
      sha256: processed.sha256,
      itemId: activeItemId,
      base64Image: processed.base64Data,
      mimeType: processed.mimeType,
      imageUrl: processed.dataUrl,
      title: titleSnap,
      description: descSnap,
      categoryHint: categorySnap,
      colorHint: colorSnap,
    })
      .then((res) => {
        if (prewarmAiRef.current?.sha256 === processed.sha256) {
          prewarmAiRef.current.embResult = res;
        }
        return res;
      })
      .catch(() => null);

    const entry: PrewarmAiEntry = {
      sha256: processed.sha256,
      recogData: null,
      embResult: null,
      promise: Promise.all([recogPromise, embPromise]).then(([recogData, embResult]) => ({
        recogData,
        embResult,
      })),
    };
    prewarmAiRef.current = entry;
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMsg(null);
    setShowImageSourcePrompt(false);
    setDetectedBoxes([]);
    setActiveBoxIndex(0);
    setVisualDescription('');
    setSuggestedTitle('');
    try {
      const processed = await processImageExifAndSha256(file);
      setPreviewUrl(processed.dataUrl);
      setBase64Image(processed.base64Data);
      setMimeType(processed.mimeType);
      setImageSha256(processed.sha256);
      setCleanBlob(processed.cleanBlob);
      startParallelImagePrewarm(processed);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '图片处理失败');
    }
  };

  const stopCameraStream = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
  };

  const handleOpenCamera = async () => {
    setShowImageSourcePrompt(false);
    // Try WebRTC camera first so both desktop and mobile browsers can take a live photo; fall back to input[capture]
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'environment' },
          audio: false,
        });
        streamRef.current = stream;
        setIsCameraModalOpen(true);
        setTimeout(() => {
          if (videoRef.current) {
            videoRef.current.srcObject = stream;
            videoRef.current.play().catch(() => {});
          }
        }, 80);
        return;
      } catch {
        // Fallback to native file input with capture="environment"
      }
    }
    cameraInputRef.current?.click();
  };

  const handleCapturePhotoFromVideo = async () => {
    const video = videoRef.current;
    if (!video) return;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth || 640;
    canvas.height = video.videoHeight || 480;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    stopCameraStream();
    setIsCameraModalOpen(false);

    canvas.toBlob(
      async (blob) => {
        if (!blob) return;
        const file = new File([blob], `camera_${Date.now()}.jpg`, { type: 'image/jpeg' });
        try {
          setDetectedBoxes([]);
          setActiveBoxIndex(0);
          setVisualDescription('');
          setSuggestedTitle('');
          const processed = await processImageExifAndSha256(file);
          setPreviewUrl(processed.dataUrl);
          setBase64Image(processed.base64Data);
          setMimeType(processed.mimeType);
          setImageSha256(processed.sha256);
          setCleanBlob(processed.cleanBlob);
          startParallelImagePrewarm(processed);
        } catch (err) {
          setErrorMsg(err instanceof Error ? err.message : '拍照处理失败');
        }
      },
      'image/jpeg',
      0.9
    );
  };

  const handleRunSmartMatch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !description.trim()) {
      setErrorMsg('请填写物品名称和外观特征描述');
      return;
    }
    if (roleMode === 'lost' && rewardAmount > availableWalletBalance) {
      setErrorMsg(
        `悬赏金额（¥${rewardAmount}）超出当前钱包可用余额（¥${availableWalletBalance}），请调低悬赏金额`
      );
      return;
    }

    setMatchingNow(true);
    setErrorMsg(null);
    setPublishedSuccessItem(null);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 14000);

    try {
      const tempId = `probe_${roleMode}_${Date.now()}`;
      const sha = imageSha256 || `sha256_probe_${tempId}`;
      const composedLoc = composeCampusLocation(locationArea, locationDetail);
      const hasImageInput = Boolean(base64Image || previewUrl);

      let recogData: Record<string, any> = {};
      let embRes: { embedding: ImageEmbedding; cacheHit: boolean } | null = null;

      // Reuse pre-warmed vision + embedding results if the image was already processed on upload!
      const matchingPrewarm =
        hasImageInput && imageSha256 && prewarmAiRef.current?.sha256 === imageSha256
          ? prewarmAiRef.current
          : null;

      const [loadedClientEmbs] = await Promise.all([
        ensureClientEmbeddingsLoaded(),
        (async () => {
          if (matchingPrewarm) {
            const warmed = await matchingPrewarm.promise;
            if (warmed.recogData) recogData = warmed.recogData;
            if (warmed.embResult) embRes = warmed.embResult;
          }

          const needRecog = !recogData || Object.keys(recogData).length === 0;
          const needEmb = hasImageInput && !embRes;

          if (needRecog || needEmb) {
            const [recogSettled, embSettled] = await Promise.allSettled([
              needRecog
                ? fetch('/api/tasks/recognize', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    signal: controller.signal,
                    body: JSON.stringify({
                      taskId: `task_${tempId}`,
                      itemId: tempId,
                      idempotencyKey: imageSha256 ? `idem_img_${imageSha256}` : `idem_${tempId}`,
                      base64Image: base64Image || undefined,
                      mimeType,
                      imageUrl: previewUrl || undefined,
                      title: title.trim(),
                      description: description.trim(),
                      userCategoryHint: campusCategory,
                    }),
                  })
                : Promise.resolve(null),
              needEmb
                ? getOrEncodeCachedEmbedding({
                    sha256: sha,
                    itemId: tempId,
                    base64Image: base64Image || undefined,
                    mimeType,
                    imageUrl: previewUrl || undefined,
                    title: title.trim(),
                    description: description.trim(),
                    categoryHint: campusCategory,
                    colorHint: color || '未知',
                  })
                : Promise.resolve(embRes),
            ]);

            if (needRecog) {
              const recogResp = recogSettled.status === 'fulfilled' ? recogSettled.value : null;
              recogData = recogResp && recogResp.ok ? await recogResp.json() : {};
            }
            if (needEmb) {
              embRes = embSettled.status === 'fulfilled' ? embSettled.value : null;
            }
          }
        })(),
      ]);

      const mappedCat: CampusCategory | undefined = recogData.mappedCampusCategory;

      // M1: Automatically apply recognised campusCategory to the form when recognition completes
      let finalCategory: CampusCategory = campusCategory;
      if (mappedCat && mappedCat !== 'unknown' && !userManuallySelectedCategory) {
        finalCategory = mappedCat;
        setCampusCategory(mappedCat);
      } else if (campusCategory === 'unknown') {
        finalCategory = mappedCat && mappedCat !== 'unknown' ? mappedCat : '数码电子';
        setCampusCategory(finalCategory);
      }

      const finalColor = color.trim() || recogData.color || '未知';
      if (!color.trim() && recogData.color && recogData.color !== '未知') {
        setColor(recogData.color);
      }
      const finalBrand = brand.trim() || recogData.brand || '';
      if (!brand.trim() && recogData.brand) {
        setBrand(recogData.brand);
      }
      const extractedKeywords: string[] = Array.isArray(recogData.keywords)
        ? recogData.keywords
        : [];

      if (hasImageInput && Array.isArray(recogData.detectedObjects) && recogData.detectedObjects.length > 0) {
        setDetectedBoxes(recogData.detectedObjects);
        setActiveBoxIndex(0);
      }
      if (hasImageInput && recogData.visualDescription) {
        setVisualDescription(String(recogData.visualDescription));
      }

      const resolvedEmb = (embRes as { embedding: ImageEmbedding; cacheHit: boolean } | null)
        ?.embedding;

      const virtualItem: LostFoundItem = {
        id: tempId,
        type: roleMode,
        title: title.trim(),
        description: description.trim(),
        campusCategory: finalCategory,
        rawModelClass: recogData.rawModelClass || 'object',
        color: finalColor,
        quantity: 1,
        brand: finalBrand,
        rewardAmount: roleMode === 'lost' ? rewardAmount : 0,
        locationArea,
        locationDetail: locationDetail.trim(),
        location: composedLoc,
        eventTime,
        conditionText: '正常',
        keywords: extractedKeywords,
        bbox:
          Array.isArray(recogData.bbox) && recogData.bbox.length === 4
            ? (recogData.bbox as [number, number, number, number])
            : detectedBoxes[activeBoxIndex]?.bbox,
        detectedObjects:
          Array.isArray(recogData.detectedObjects) && recogData.detectedObjects.length > 0
            ? recogData.detectedObjects
            : detectedBoxes.length > 0
            ? detectedBoxes
            : undefined,
        visualDescription: recogData.visualDescription || visualDescription || undefined,
        imageUrl: previewUrl,
        imageSha256: sha,
        embeddingId: resolvedEmb?.id,
        status: 'matching',
        ownerUid: currentUser.uid,
        ownerName: currentUser.displayName,
        createdAt: new Date().toISOString(),
      };

      const oppositeItems = items.filter(
        (it) =>
          it.type !== roleMode &&
          it.status !== 'delisted' &&
          it.status !== 'returned'
      );

      const allEmbeddings = mergeEmbeddingLists(
        embeddings,
        loadedClientEmbs.length > 0 ? loadedClientEmbs : getCachedClientEmbeddings()
      );

      const embByItemId = new Map<string, ImageEmbedding>();
      const embById = new Map<string, ImageEmbedding>(allEmbeddings.map((e) => [e.id, e]));
      const embBySha = new Map<string, ImageEmbedding>(
        allEmbeddings.filter((e) => Boolean(e.sha256)).map((e) => [e.sha256, e])
      );
      const embByDirectItemId = new Map<string, ImageEmbedding>(
        allEmbeddings.filter((e) => Boolean(e.itemId)).map((e) => [e.itemId!, e])
      );
      if (resolvedEmb) {
        embById.set(resolvedEmb.id, resolvedEmb);
        if (resolvedEmb.sha256) {
          embBySha.set(resolvedEmb.sha256, resolvedEmb);
        }
      }

      for (const it of oppositeItems) {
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
      if (resolvedEmb) {
        embByItemId.set(virtualItem.id, resolvedEmb);
      }

      const recallAndRerank = executeThreeWayRecallAndRerank(
        virtualItem,
        oppositeItems,
        embByItemId,
        DEFAULT_MATCHING_CONFIG,
        'three_way_rerank'
      );

      const itemMap = new Map(oppositeItems.map((i) => [i.id, i]));
      // [B1] Filter smart-match results view strictly to totalScore >= 58.0 (decisionThreshold)
      const paired = recallAndRerank.matches
        .filter((ev) => ev.totalScore >= DEFAULT_MATCHING_CONFIG.decisionThreshold)
        .map((ev) => {
          const oppId = roleMode === 'lost' ? ev.foundItemId : ev.lostItemId;
          const oppItem = itemMap.get(oppId);
          return oppItem ? { evalResult: ev, targetItem: oppItem } : null;
        })
        .filter((x): x is { evalResult: EvaluatedCandidate; targetItem: LostFoundItem } =>
          Boolean(x)
        );

      setCandidateResults(paired);
      setHasSearched(true);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '匹配失败，请重试');
    } finally {
      clearTimeout(timer);
      setMatchingNow(false);
    }
  };

  const handleDirectPublishPost = async () => {
    if (publishingNow) return;
    if (publishedSuccessItem) {
      setErrorMsg('该帖子已发布成功，无需重复提交');
      return;
    }
    if (!title.trim() || !description.trim()) {
      setErrorMsg('请先填写物品名称和特征描述');
      return;
    }
    if (roleMode === 'lost' && rewardAmount > availableWalletBalance) {
      setErrorMsg(
        `悬赏金额（¥${rewardAmount}）超出当前钱包可用余额（¥${availableWalletBalance}），请调低悬赏金额后再发布`
      );
      return;
    }
    setPublishingNow(true);
    setErrorMsg(null);

    const stableItemId = draftItemId || `item_${roleMode}_${Date.now()}`;
    if (!draftItemId) {
      setDraftItemId(stableItemId);
    }

    let publishTimeoutHandle: ReturnType<typeof setTimeout> | null = null;
    try {
      const publishWorkflowPromise = (async () => {
        let finalImageUrl = previewUrl;
        let finalStoragePath = '';

        // Resolve Storage upload + pre-warmed AI tasks concurrently
        const uploadTask = (async () => {
          if (cleanBlob && imageSha256) {
            if (prewarmUploadRef.current?.sha256 === imageSha256) {
              return prewarmUploadRef.current.promise;
            }
            return uploadCleanedImageToStorage(
              stableItemId,
              imageSha256,
              cleanBlob,
              previewUrl
            );
          }
          return {
            imageUrl: previewUrl,
            storagePath: previewUrl ? `items/${imageSha256 || 'upload'}.jpg` : '',
          };
        })();

        const prewarmAiTask =
          imageSha256 && prewarmAiRef.current?.sha256 === imageSha256
            ? prewarmAiRef.current.promise
            : Promise.resolve({ recogData: null, embResult: null });

        const [up, warmedAi] = await Promise.all([uploadTask, prewarmAiTask]);
        finalImageUrl = up.imageUrl;
        finalStoragePath = up.storagePath;

        const composedLoc = composeCampusLocation(locationArea, locationDetail);
        const result = await publishItemWithRecognitionWorkflow({
          draftItemId: stableItemId,
          userManuallySelectedCategory,
          type: roleMode,
          title: title.trim(),
          description: description.trim(),
          campusCategory,
          color: color.trim() || '未知',
          quantity: 1,
          brand: brand.trim(),
          rewardAmount: roleMode === 'lost' ? rewardAmount : 0,
          locationArea,
          locationDetail: locationDetail.trim(),
          location: composedLoc,
          eventTime,
          conditionText: '正常',
          verificationQuestion: verificationQuestion.trim() || undefined,
          imageUrl: finalImageUrl,
          storagePath: finalStoragePath,
          imageSha256: imageSha256 || undefined,
          base64Image: base64Image || undefined,
          mimeType,
          actor: currentUser,
          knownItems: items,
          prewarmedRecognition: warmedAi.recogData,
          prewarmedEmbedding: warmedAi.embResult,
        });

        // M1: Sync form's category dropdown with the recognised category applied to the published item
        if (result.item.campusCategory && result.item.campusCategory !== 'unknown') {
          setCampusCategory(result.item.campusCategory);
        }

        // Complete UI state & navigate immediately without blocking on secondary match persistence!
        setPublishedSuccessItem(result.item);
        onPublishedNewItem(result.item);

        void (async () => {
          try {
            const loadedEmbs = await ensureClientEmbeddingsLoaded();
            const baseEmbs = mergeEmbeddingLists(embeddings, loadedEmbs);
            const mergedEmbeddings = result.embedding
              ? [result.embedding, ...baseEmbs.filter((e) => e.id !== result.embedding!.id)]
              : baseEmbs;

            await runAndPersistMatchesForItem(
              result.item,
              [
                result.item,
                ...items.filter(
                  (i) =>
                    i.status !== 'delisted' &&
                    i.status !== 'returned' &&
                    i.id !== result.item.id
                ),
              ],
              mergedEmbeddings,
              matches
            );
            await onDataMutated();
          } catch {
            // Non-blocking background match persistence
          }
        })();
      })();

      const timeoutGuardPromise = new Promise<never>((_, reject) => {
        publishTimeoutHandle = setTimeout(() => {
          reject(new Error('发布请求等待超时'));
        }, 20000);
      });

      await Promise.race([publishWorkflowPromise, timeoutGuardPromise]);
    } catch (err) {
      // P1-3: Check persisted Firestore item/task state so a completed or degraded background publish can recover independently
      try {
        const persistedItemSnap = await getDoc(doc(db, 'items', stableItemId));
        if (persistedItemSnap.exists()) {
          const persistedItem = persistedItemSnap.data() as LostFoundItem;
          if (
            persistedItem.recognitionStatus === 'succeeded' ||
            persistedItem.status === 'matching'
          ) {
            setPublishedSuccessItem(persistedItem);
            onPublishedNewItem(persistedItem);
            void (async () => {
              try {
                const loadedEmbs = await ensureClientEmbeddingsLoaded();
                await runAndPersistMatchesForItem(
                  persistedItem,
                  [
                    persistedItem,
                    ...items.filter(
                      (i) =>
                        i.status !== 'delisted' &&
                        i.status !== 'returned' &&
                        i.id !== persistedItem.id
                    ),
                  ],
                  mergeEmbeddingLists(embeddings, loadedEmbs),
                  matches
                );
                await onDataMutated();
              } catch {
                // Ignore background match recovery error
              }
            })();
            return;
          }
        }
      } catch {
        // Ignore recovery lookup failure and surface original error
      }
      setErrorMsg(err instanceof Error ? err.message : '发布失败，请点击重试');
    } finally {
      if (publishTimeoutHandle) clearTimeout(publishTimeoutHandle);
      setPublishingNow(false);
    }
  };

  // ==================== STEP 0: XIANYU-STYLE TWO-OPTION CHOOSER SCREEN (参考上传截图1) ====================
  if (stepMode === 'chooser') {
    return (
      <div className="min-h-[78vh] flex flex-col justify-between bg-gradient-to-b from-[#FFFDF9] via-white to-[#F6F7FB] -mx-3.5 -mt-3 px-5 pt-10 pb-8">
        {/* Top Headline */}
        <div className="space-y-1.5 pt-2">
          <h1 className="text-2xl font-black tracking-tight text-slate-900">
            寻找失物 · 归还拾物
          </h1>
          <p className="text-xs text-slate-500">
            快速发布校园寻物与招领信息
          </p>
        </div>

        {/* Bottom Option Cards Area */}
        <div className="space-y-5 mt-auto">
          <div className="space-y-3">
            {/* Option 1: 我东西丢了 */}
            <button
              type="button"
              onClick={() => {
                setRoleMode('lost');
                setDraftItemId(`item_lost_${Date.now()}`);
                setEventTime(getCurrentLocalDateTimeValue());
                setPublishedSuccessItem(null);
                setUserManuallySelectedCategory(false);
                setErrorMsg(null);
                setHasSearched(false);
                setStepMode('form');
              }}
              className="w-full p-5 rounded-3xl bg-[#FFF6DF] hover:bg-[#FFEFCA] border border-orange-200/60 flex items-center gap-4 text-left transition-all cursor-pointer active:scale-[0.99] shadow-2xs"
            >
              <div className="w-12 h-12 rounded-2xl bg-[#FF8A00] text-white flex items-center justify-center shrink-0 shadow-xs">
                <Search className="w-6 h-6" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-base font-extrabold text-slate-900">我东西丢了</div>
                <div className="text-xs text-slate-600 mt-0.5">
                  寻物启事 · 支持悬赏酬谢
                </div>
              </div>
            </button>

            {/* Option 2: 我捡到东西了 */}
            <button
              type="button"
              onClick={() => {
                setRoleMode('found');
                setDraftItemId(`item_found_${Date.now()}`);
                setEventTime(getCurrentLocalDateTimeValue());
                setPublishedSuccessItem(null);
                setUserManuallySelectedCategory(false);
                setErrorMsg(null);
                setHasSearched(false);
                setStepMode('form');
              }}
              className="w-full p-5 rounded-3xl bg-[#EEF6FF] hover:bg-[#E0EEFF] border border-blue-200/60 flex items-center gap-4 text-left transition-all cursor-pointer active:scale-[0.99] shadow-2xs"
            >
              <div className="w-12 h-12 rounded-2xl bg-[#1677FF] text-white flex items-center justify-center shrink-0 shadow-xs">
                <HandHeart className="w-6 h-6" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-base font-extrabold text-slate-900">我捡到东西了</div>
                <div className="text-xs text-slate-600 mt-0.5">
                  拾物招领 · 快速联系失主
                </div>
              </div>
            </button>
          </div>

          {/* Close X Button at bottom center (matching Xianyu screenshot) */}
          {onClosePublishTab && (
            <div className="pt-2 flex justify-center">
              <button
                type="button"
                onClick={onClosePublishTab}
                aria-label="关闭发布页面"
                className="w-10 h-10 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-700 flex items-center justify-center cursor-pointer transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  // ==================== STEP 1 & 2: FORMAL PUBLISH & SMART MATCH VIEW ====================
  return (
    <div className="space-y-3.5 pb-8">
      {/* Top Bar: Back to Chooser + Current Role Switch */}
      <div className="bg-white rounded-3xl p-3.5 shadow-2xs border border-slate-200/70 flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setStepMode('chooser')}
          className="px-2.5 py-1.5 rounded-xl hover:bg-slate-100 text-xs font-bold text-slate-700 flex items-center gap-1 cursor-pointer"
        >
          <ChevronLeft className="w-4 h-4" />
          <span>重选类型</span>
        </button>

        <div className="flex items-center gap-1.5 p-1 bg-slate-100 rounded-2xl">
          <button
            type="button"
            onClick={() => {
              setRoleMode('lost');
              setHasSearched(false);
            }}
            className={`px-3 py-1 rounded-xl text-xs font-bold transition-all cursor-pointer ${
              roleMode === 'lost'
                ? 'bg-[#FF5000] text-white shadow-2xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            我东西丢了
          </button>
          <button
            type="button"
            onClick={() => {
              setRoleMode('found');
              setHasSearched(false);
            }}
            className={`px-3 py-1 rounded-xl text-xs font-bold transition-all cursor-pointer ${
              roleMode === 'found'
                ? 'bg-[#0066CC] text-white shadow-2xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            我捡到东西了
          </button>
        </div>
      </div>

      {/* Main Formal Publish & Match Card */}
      <div className="bg-white rounded-3xl p-4 shadow-2xs border border-slate-200/80 space-y-4">
        <form onSubmit={handleRunSmartMatch} className="space-y-3.5">
          {/* Hidden File Inputs for Gallery & Camera */}
          <input
            ref={galleryInputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            onChange={handleFileChange}
            className="hidden"
          />
          <input
            ref={cameraInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            onChange={handleFileChange}
            className="hidden"
          />

          {/* Single Image Upload Area with Live Zero-Shot Visual Object Detection Overlay */}
          {previewUrl ? (
            <div className="rounded-2xl bg-slate-50 border border-slate-200/90 overflow-hidden">
              <div className="bg-slate-950/95 flex items-center justify-center p-2.5">
                <div className="relative inline-block max-w-full leading-none">
                  <img
                    src={previewUrl}
                    alt="物品图片"
                    className="block max-w-full max-h-60 w-auto h-auto rounded-lg select-none"
                  />

                  {!recognizingImage &&
                    detectedBoxes.map((box, idx) => {
                      const [x1, y1, x2, y2] = box.bbox;
                      if (x2 <= x1 || y2 <= y1) return null;
                      const isActive = idx === activeBoxIndex;
                      const placeLabelInside = y1 < 90;
                      return (
                        <button
                          key={`${box.rawModelClass}_${idx}`}
                          type="button"
                          onClick={() => {
                            setActiveBoxIndex(idx);
                            applyDetectedObjectToForm(box, true);
                          }}
                          style={{
                            left: `${x1 / 10}%`,
                            top: `${y1 / 10}%`,
                            width: `${(x2 - x1) / 10}%`,
                            height: `${(y2 - y1) / 10}%`,
                          }}
                          className={`absolute rounded-md transition-all cursor-pointer text-left ${
                            isActive
                              ? 'border-2 border-[#FF6B2C] bg-[#FF6B2C]/12 shadow-[0_0_0_1px_rgba(255,255,255,0.45)] z-20'
                              : 'border-[1.5px] border-sky-400/90 bg-sky-400/10 hover:bg-sky-400/20 z-10'
                          }`}
                          title={`${box.label} (${Math.round(box.confidence * 100)}%)`}
                        >
                          <span
                            className={`absolute left-0 ${
                              placeLabelInside ? 'top-0 rounded-br-md' : '-top-5 rounded-t-md'
                            } px-1.5 py-0.5 text-[10px] font-bold leading-tight whitespace-nowrap text-white shadow-xs ${
                              isActive ? 'bg-[#FF6B2C]' : 'bg-sky-600/95'
                            }`}
                          >
                            {box.label} {Math.round(box.confidence * 100)}%
                          </span>
                        </button>
                      );
                    })}

                  {recognizingImage && (
                    <div className="absolute inset-0 bg-slate-950/45 backdrop-blur-[1px] rounded-lg flex items-center justify-center">
                      <div className="px-3 py-1.5 rounded-xl bg-slate-900/90 text-white text-xs font-semibold flex items-center gap-2 border border-white/15">
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-[#FF6B2C]" />
                        <span>正在识别物品特征...</span>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              <div className="px-3.5 py-2.5 bg-white border-t border-slate-200/80 flex items-center justify-between gap-2.5">
                <div className="min-w-0 flex-1">
                  {recognizingImage ? (
                    <div className="text-xs font-semibold text-slate-600 flex items-center gap-1.5">
                      <ScanSearch className="w-3.5 h-3.5 text-[#FF6B2C] shrink-0" />
                      <span className="truncate">正在定位画面主体并提取特征</span>
                    </div>
                  ) : detectedBoxes.length > 0 ? (
                    <div className="space-y-0.5">
                      <div className="text-xs font-bold text-slate-800 flex items-center gap-1.5 truncate">
                        <ScanSearch className="w-3.5 h-3.5 text-[#FF6B2C] shrink-0" />
                        <span className="truncate">
                          已定位：{detectedBoxes[activeBoxIndex]?.label || detectedBoxes[0].label}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-500 truncate">
                        {detectedBoxes.length > 1
                          ? `共识别 ${detectedBoxes.length} 个物品，点击画面框选可切换主体`
                          : visualDescription || '已自动关联物品分类与外观特征'}
                      </div>
                    </div>
                  ) : (
                    <div className="text-xs font-bold text-slate-800">已添加照片</div>
                  )}
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {!recognizingImage &&
                    ((suggestedTitle && title.trim() !== suggestedTitle) ||
                      (visualDescription && description.trim() !== visualDescription)) && (
                      <button
                        type="button"
                        onClick={() => {
                          if (suggestedTitle) setTitle(suggestedTitle);
                          if (visualDescription) setDescription(visualDescription);
                        }}
                        className="px-2.5 py-2 rounded-xl bg-orange-50 hover:bg-orange-100 border border-orange-200 text-[11px] font-bold text-[#FF5000] cursor-pointer"
                      >
                        填入识别信息
                      </button>
                    )}
                  <button
                    type="button"
                    onClick={() => setShowImageSourcePrompt(true)}
                    className="px-3 py-2 rounded-xl bg-white border border-slate-200 hover:border-slate-300 text-xs font-bold text-slate-800 flex items-center gap-1.5 cursor-pointer shadow-2xs"
                  >
                    <Upload className="w-3.5 h-3.5 text-[#FF6B2C]" />
                    <span>更换图片</span>
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="p-3.5 rounded-2xl bg-slate-50 border border-dashed border-slate-300 flex items-center justify-between gap-3">
              <div className="text-xs text-slate-600">
                <div className="font-bold text-slate-800">物品照片</div>
                <div className="text-[11px] text-slate-500 mt-0.5">
                  上传照片后自动定位物品并填充特征
                </div>
              </div>

              <button
                type="button"
                onClick={() => setShowImageSourcePrompt(true)}
                className="px-3.5 py-2 rounded-xl bg-white border border-slate-200 hover:border-slate-300 text-xs font-bold text-slate-800 flex items-center gap-1.5 cursor-pointer shrink-0 shadow-2xs"
              >
                <Upload className="w-3.5 h-3.5 text-[#FF6B2C]" />
                <span>上传图片</span>
              </button>
            </div>
          )}

          {/* Basic Item Fields */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">物品名称 *</label>
              <input
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                onBlur={() => {
                  if (title.trim()) {
                    void runQuickCategoryRecognition({ titleText: title });
                  }
                }}
                placeholder={
                  roleMode === 'lost' ? '请输入丢失的物品名称' : '请输入捡到的物品名称'
                }
                className="w-full px-3 py-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:border-[#FF6B2C]"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">物品分类</label>
              <select
                value={campusCategory}
                onChange={(e) => {
                  setCampusCategory(e.target.value as CampusCategory);
                  setUserManuallySelectedCategory(true);
                }}
                className="w-full px-3 py-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:border-[#FF6B2C]"
              >
                {CAMPUS_CATEGORIES.filter((c) => c.value !== 'unknown').map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">大体位置 *</label>
              <select
                value={locationArea}
                onChange={(e) => setLocationArea(e.target.value as CampusLocationArea)}
                className="w-full px-3 py-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:border-[#FF6B2C]"
              >
                {CAMPUS_LOCATION_AREAS.map((area) => (
                  <option key={area} value={area}>
                    {area}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                详细位置（选填）
              </label>
              <input
                type="text"
                value={locationDetail}
                onChange={(e) => setLocationDetail(e.target.value)}
                placeholder={
                  locationArea === '宿舍楼' ? '如：6号楼一楼' : '如：四楼自习区 / 201教室'
                }
                className="w-full px-3 py-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:border-[#FF6B2C]"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">颜色 / 品牌</label>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={color}
                  onChange={(e) => setColor(e.target.value)}
                  placeholder="颜色（如白色）"
                  className="w-1/2 px-3 py-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl"
                />
                <input
                  type="text"
                  value={brand}
                  onChange={(e) => setBrand(e.target.value)}
                  placeholder="品牌（选填）"
                  className="w-1/2 px-3 py-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                {roleMode === 'lost' ? '丢失时间' : '拾获时间'}
              </label>
              <input
                type="datetime-local"
                value={eventTime}
                onChange={(e) => setEventTime(e.target.value)}
                className="w-full px-3 py-2.5 text-xs font-mono bg-slate-50 border border-slate-200 rounded-xl"
              />
            </div>
          </div>

          {/* Bounty Setting for Lost Items */}
          {roleMode === 'lost' && (
            <div className="p-3.5 rounded-2xl bg-orange-50/70 border border-orange-200/80 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-orange-950">悬赏酬谢（选填）</span>
                <div className="flex items-center gap-2">
                  <span className="text-[11px] text-slate-500">
                    钱包可用 ¥{availableWalletBalance}
                  </span>
                  <span className="text-xs font-extrabold text-[#FF5000]">
                    {rewardAmount > 0 ? `¥${rewardAmount}` : '无悬赏'}
                  </span>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {[0, 10, 20, 50].map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    onClick={() => setRewardAmount(amt)}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold cursor-pointer ${
                      rewardAmount === amt
                        ? 'bg-[#FF5000] text-white'
                        : 'bg-white text-slate-700 border border-orange-200'
                    }`}
                  >
                    {amt === 0 ? '不设悬赏' : `¥${amt}`}
                  </button>
                ))}
                <input
                  type="number"
                  min={0}
                  max={9999}
                  value={rewardAmount || ''}
                  onChange={(e) =>
                    setRewardAmount(Math.max(0, Math.min(9999, Number(e.target.value) || 0)))
                  }
                  placeholder="其他金额"
                  className="w-24 px-2.5 py-1.5 text-xs font-mono bg-white border border-orange-200 rounded-xl ml-auto"
                />
              </div>
              {rewardAmount > availableWalletBalance && (
                <div className="text-[11px] font-semibold text-red-600">
                  悬赏金额超出当前钱包可用余额（¥{availableWalletBalance}），请调低金额
                </div>
              )}
            </div>
          )}

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">物品特征描述 *</label>
            <textarea
              rows={2}
              required
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              onBlur={() => {
                if (description.trim() || title.trim()) {
                  void runQuickCategoryRecognition({
                    titleText: title,
                    descText: description,
                  });
                }
              }}
              placeholder="请简单描述物品外观特征（如保护壳、贴纸、挂件等）..."
              className="w-full px-3 py-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:border-[#FF6B2C]"
            />
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              {roleMode === 'lost' ? '归还核验问题（选填）' : '认领核验问题（选填）'}
            </label>
            <input
              type="text"
              value={verificationQuestion}
              onChange={(e) => setVerificationQuestion(e.target.value)}
              placeholder={
                roleMode === 'lost'
                  ? '选填，如：外壳贴纸图案'
                  : '选填，如：证件尾号或钥匙扣挂件'
              }
              className="w-full px-3 py-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:border-[#FF6B2C]"
            />
          </div>

          {errorMsg && (
            <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>{errorMsg}</span>
              </div>
              {!publishingNow && !matchingNow && title.trim() && description.trim() && (
                <button
                  type="button"
                  onClick={handleDirectPublishPost}
                  className="px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-700 text-white text-[11px] font-bold shrink-0 cursor-pointer"
                >
                  重试发布
                </button>
              )}
            </div>
          )}

          <div className="grid grid-cols-2 gap-2.5 pt-1">
            <button
              type="submit"
              disabled={matchingNow || publishingNow}
              className="py-3 rounded-2xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold flex items-center justify-center gap-1.5 shadow-sm transition-all cursor-pointer disabled:opacity-60"
            >
              {matchingNow ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin text-[#FF6B2C]" />
                  <span>正在查找相似物品...</span>
                </>
              ) : (
                <>
                  <Search className="w-4 h-4 text-[#FF6B2C]" />
                  <span>先匹配已有{roleMode === 'lost' ? '拾物' : '失物'}</span>
                </>
              )}
            </button>

            <button
              type="button"
              disabled={publishingNow || matchingNow}
              onClick={handleDirectPublishPost}
              className="py-3 rounded-2xl bg-[#FF6B2C] hover:bg-[#E85A1E] text-white text-xs font-bold flex items-center justify-center gap-1.5 shadow-sm transition-all cursor-pointer disabled:opacity-60"
            >
              {publishingNow ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>正在发布...</span>
                </>
              ) : (
                <>
                  <FilePlus2 className="w-4 h-4" />
                  <span>直接发布{roleMode === 'lost' ? '失物帖' : '拾物帖'}</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>

      {/* Match Results Section */}
      {hasSearched && (
        <div className="bg-white rounded-3xl p-4 shadow-2xs border border-slate-200/80 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold text-slate-900">
              为您找到 {candidateResults.length} 条相似的
              {roleMode === 'lost' ? '拾物招领' : '失物求助'}
            </h2>
            <span className="text-[11px] text-slate-400">按相似度从高到低排列</span>
          </div>

          {candidateResults.length === 0 ? (
            <div className="py-6 text-center">
              <div className="text-xs font-bold text-slate-700">
                暂未找到相似的{roleMode === 'lost' ? '拾物' : '失物'}帖子
              </div>
            </div>
          ) : (
            <div className="space-y-2.5">
              {candidateResults.map(({ evalResult, targetItem }) => (
                <div
                  key={targetItem.id}
                  className="p-3 rounded-2xl bg-slate-50 border border-slate-200/80 space-y-2.5"
                >
                  <div className="flex items-start gap-3">
                    <ResilientItemImage
                      src={targetItem.imageUrl}
                      alt={targetItem.title}
                      category={targetItem.campusCategory}
                      className="w-18 h-18 rounded-xl object-cover border border-slate-200 shrink-0"
                    />
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="px-2 py-0.5 rounded-md bg-emerald-100 text-emerald-800 text-[10px] font-bold">
                          匹配度 {evalResult.totalScore.toFixed(0)}%
                        </span>
                        {targetItem.type === 'lost' && (targetItem.rewardAmount || 0) > 0 && (
                          <span className="text-xs font-extrabold text-[#FF5000]">
                            悬赏 ¥{targetItem.rewardAmount}
                          </span>
                        )}
                      </div>

                      <h3 className="text-xs font-bold text-slate-900 line-clamp-1">
                        {targetItem.title}
                      </h3>

                      <div className="text-[11px] text-slate-500 flex items-center gap-1">
                        <MapPin className="w-3 h-3 text-slate-400 shrink-0" />
                        <span className="truncate">{targetItem.location}</span>
                      </div>

                      <p className="text-[11px] text-slate-600 line-clamp-1">
                        {targetItem.description}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200/60">
                    <button
                      type="button"
                      onClick={() => onOpenItemDetail(targetItem)}
                      className="px-3 py-1.5 rounded-xl bg-white hover:bg-slate-100 text-slate-700 border border-slate-200 text-xs font-semibold cursor-pointer"
                    >
                      查看详情
                    </button>
                    <button
                      type="button"
                      onClick={() => onOpenChatForItem(targetItem.id)}
                      className="px-3 py-1.5 rounded-xl bg-[#FF6B2C] hover:bg-[#E85A1E] text-white text-xs font-bold flex items-center gap-1 cursor-pointer"
                    >
                      <MessageCircle className="w-3.5 h-3.5" />
                      <span>发私信联系</span>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Bottom Publish Confirmation */}
          <div className="pt-2 border-t border-slate-100">
            {publishedSuccessItem ? (
              <div className="p-3 rounded-2xl bg-emerald-50 border border-emerald-200 flex items-center gap-2 text-xs text-emerald-900 font-bold">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                <span>已成功发布：《{publishedSuccessItem.title}》</span>
              </div>
            ) : (
              <button
                type="button"
                disabled={publishingNow}
                onClick={handleDirectPublishPost}
                className="w-full py-3 rounded-2xl bg-[#FF5000] hover:bg-[#E04600] text-white text-xs font-bold flex items-center justify-center gap-1.5 shadow-sm cursor-pointer disabled:opacity-60"
              >
                <FilePlus2 className="w-4 h-4" />
                <span>
                  {candidateResults.length > 0
                    ? `以上都不是我的物品，直接发布${roleMode === 'lost' ? '失物帖' : '拾物帖'}`
                    : `立即发布为${roleMode === 'lost' ? '失物求助帖' : '拾物招领帖'}`}
                </span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* ==================== SINGLE UPLOAD BUTTON PROMPT: GALLERY OR CAMERA ==================== */}
      {showImageSourcePrompt && (
        <div
          onClick={() => setShowImageSourcePrompt(false)}
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white w-full max-w-sm rounded-t-3xl sm:rounded-3xl p-4 space-y-2.5 shadow-2xl"
          >
            <div className="text-center py-1 text-xs font-bold text-slate-500">
              添加照片
            </div>

            <button
              type="button"
              onClick={() => {
                setShowImageSourcePrompt(false);
                galleryInputRef.current?.click();
              }}
              className="w-full py-3.5 px-4 rounded-2xl bg-slate-50 hover:bg-orange-50 text-slate-900 font-bold text-sm flex items-center justify-center gap-2.5 transition-colors cursor-pointer"
            >
              <ImageIcon className="w-5 h-5 text-[#FF6B2C]" />
              <span>从图库上传图片</span>
            </button>

            <button
              type="button"
              onClick={handleOpenCamera}
              className="w-full py-3.5 px-4 rounded-2xl bg-slate-50 hover:bg-blue-50 text-slate-900 font-bold text-sm flex items-center justify-center gap-2.5 transition-colors cursor-pointer"
            >
              <Camera className="w-5 h-5 text-[#0066CC]" />
              <span>打开摄像机拍照</span>
            </button>

            <button
              type="button"
              onClick={() => setShowImageSourcePrompt(false)}
              className="w-full py-3 rounded-2xl bg-white hover:bg-slate-100 text-slate-500 font-semibold text-xs cursor-pointer"
            >
              取消
            </button>
          </div>
        </div>
      )}

      {/* ==================== LIVE CAMERA CAPTURE MODAL ==================== */}
      {isCameraModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/85 flex flex-col items-center justify-center p-4">
          <div className="w-full max-w-sm bg-slate-900 rounded-3xl overflow-hidden border border-white/15 shadow-2xl">
            <div className="px-4 py-3 flex items-center justify-between text-white text-xs font-bold">
              <span>拍摄物品照片</span>
              <button
                type="button"
                onClick={() => {
                  stopCameraStream();
                  setIsCameraModalOpen(false);
                }}
                className="p-1 rounded-full hover:bg-white/10 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <video
              ref={videoRef}
              playsInline
              muted
              className="w-full h-72 object-cover bg-black"
            />
            <div className="p-4 flex items-center justify-center">
              <button
                type="button"
                onClick={handleCapturePhotoFromVideo}
                className="px-6 py-2.5 rounded-full bg-[#FF6B2C] text-white text-xs font-bold flex items-center gap-2 shadow-lg cursor-pointer"
              >
                <Camera className="w-4 h-4" />
                <span>拍照并使用图片</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
