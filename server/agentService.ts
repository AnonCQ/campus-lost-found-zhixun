/**
 * Campus Lost & Found Hybrid RAG + Tool-Calling AI Agent Service (Cloud Edition)
 *
 * Powered by:
 * - Google Gemini Native Function Calling (`GEMINI_MODEL = 'gemini-4-hydrogen'` via `@google/genai`)
 * - Hybrid RAG (`CampusRagService`: TF-IDF Campus Knowledge Base + `gemini-embedding-2` Cross-Modal Vector Search)
 * - Live Firestore Data Snapshot (items, users, claims, matches, image_embeddings)
 *
 * Exposed Tools (6 real tools):
 * 1. retrieve_campus_knowledge : TF-IDF retrieval over campus policies, locations, card-loss & handover rules
 * 2. search_campus_items       : Keyword/category/location search over live active Firestore items
 * 3. match_item_description    : 7D rule engine + `gemini-embedding-2` cross-modal text-to-image matching
 * 4. draft_publish_form        : Extracts structured Lost/Found publish draft for 1-click form autofill
 * 5. get_user_status           : Queries current user's posts, claims, high-score matches & wallet (enforces P0-2 voucher isolation)
 * 6. get_campus_stats          : Queries live campus lost/found hotspots, category stats, recovery rate & Cloud AI stack info
 */

import {
  ThinkingLevel,
  Type,
  type Content,
  type FunctionDeclaration,
  type GoogleGenAI,
} from '@google/genai';
import {
  CAMPUS_CATEGORIES,
  CAMPUS_LOCATION_AREAS,
  type CampusCategory,
  type CampusLocationArea,
  type ClaimRecord,
  DEFAULT_MATCHING_CONFIG,
  EMBEDDING_MODEL_VERSION,
  GEMINI_MODEL,
  type ImageEmbedding,
  type LostFoundItem,
  type MatchRecord,
  RECOGNITION_MODEL_VERSION,
  resolveClaimRoleActors,
  type UserProfile,
} from '../src/types/models.ts';
import {
  evaluateCandidatePair,
  extractBrands,
  extractColors,
  extractSemanticTokens,
} from '../src/services/matchingEngine.ts';
import { campusRagService, type RetrievedKnowledgeHit } from './ragService.ts';

export interface LiveCampusSnapshot {
  users: UserProfile[];
  items: LostFoundItem[];
  embeddings: ImageEmbedding[];
  matches: MatchRecord[];
  claims: ClaimRecord[];
}

export interface AgentChatMessageInput {
  role: 'user' | 'assistant';
  content: string;
}

export interface AgentPublishDraftPayload {
  type: 'lost' | 'found';
  title: string;
  description: string;
  campusCategory: CampusCategory;
  color: string;
  brand: string;
  locationArea: CampusLocationArea | string;
  locationDetail: string;
  rewardAmount: number;
  verificationQuestion: string;
}

export interface AgentToolTrace {
  tool: string;
  summary: string;
  latencyMs: number;
}

export interface AgentChatResult {
  reply: string;
  provider: string;
  model: string;
  toolTraces: AgentToolTrace[];
  ragSources: RetrievedKnowledgeHit[];
  recommendedItems: LostFoundItem[];
  publishDraft: AgentPublishDraftPayload | null;
  latencyMs: number;
}

export class AgentServiceError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode = 502) {
    super(message);
    this.name = 'AgentServiceError';
    this.statusCode = statusCode;
  }
}

const VALID_CATEGORY_VALUES: CampusCategory[] = CAMPUS_CATEGORIES.map((c) => c.value);
const VALID_LOCATION_AREAS: string[] = [...CAMPUS_LOCATION_AREAS];

const SYSTEM_PROMPT = `你是「智寻校园」官方寻物小助手，负责为师生提供校园失物招领服务与即时协助。
你可以调用工具查询校园失物招领指引、检索校内在库失物与拾物信息、按物品描述匹配线索、协助整理寻物或招领草稿、查询用户的发帖与认领进度，以及查看校内丢物热点统计。

回复要求：
1. 咨询失物招领流程、一卡通/银行卡挂失补办、各楼宇暂存点、贵重物品应急处理、交接码规范、悬赏结算、保管期限、隐私保护或纠纷申诉时，优先调用 retrieve_campus_knowledge 查询校园指南并准确回答。
2. 用户描述丢了或捡到物品想找线索时，优先调用 match_item_description 或 search_campus_items 查询真实在库记录，绝不编造不存在的帖子。
3. 用户希望帮忙写寻物启事或招领启事时，调用 draft_publish_form 生成草稿，方便用户直接填入发布页。
4. 用户查询自己的认领进度、发帖记录或钱包余额时，调用 get_user_status，严格保护隐私，不泄露他人信息。
5. 用户询问校内丢物高发区域或找回情况时，调用 get_campus_stats 回答。
6. 保持正式上架 App 客服助手的自然、简洁、亲和语气，禁止在回复中提及 RAG、Firestore、向量维度、模型代号、API 或课程作业等内部技术字眼。`;

const AGENT_FUNCTION_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'retrieve_campus_knowledge',
    description:
      '从校园失物招领规章制度与服务指南知识库中执行 RAG 检索（包括服务网点地址与值班时间、一卡通/银行卡挂失补办、贵重电子设备应急流程、6位交接码与防冒领规范、悬赏结算规则、各楼宇暂存点、保管期限、EXIF隐私保护、系统AI技术原理、纠纷申诉等）。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: '用户的政策、流程、网点或技术原理问题',
        },
        top_k: {
          type: Type.INTEGER,
          description: '返回最相关的知识片段条数，默认 3，范围 1 至 5',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'search_campus_items',
    description:
      '按关键词、失物/拾物类型、分类或校园区域检索当前实时在库的校园失物招领帖子。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: '物品名称、特征、品牌或颜色关键词，例如 MacBook、校园卡、白色耳机',
        },
        item_type: {
          type: Type.STRING,
          description: '筛选类型：lost（寻物）、found（拾物）或 all（全部）',
          enum: ['lost', 'found', 'all'],
        },
        category: {
          type: Type.STRING,
          description: '可选分类，如 数码电子、证件卡类、水杯雨伞、箱包服饰、图书文具、钥匙配饰、运动生活',
        },
        location_area: {
          type: Type.STRING,
          description: '可选校园区域，如 图书馆、1号教学楼、2号教学楼、3号教学楼、食堂、操场、体育馆、宿舍楼、实验楼、校门口',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'match_item_description',
    description:
      '根据用户的口语描述，调用 7 维规则匹配引擎 + gemini-embedding-2 跨模态文搜图检索，在相反类型的真实帖子中寻找高相似度线索。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        item_type: {
          type: Type.STRING,
          description: '用户当前身份对应的帖子类型：丢了东西传 lost（将自动去拾物库找），捡到东西传 found（将自动去寻物库找）',
          enum: ['lost', 'found'],
        },
        description: {
          type: Type.STRING,
          description: '物品外观、品牌、颜色、贴纸、地点等详细描述',
        },
        location: {
          type: Type.STRING,
          description: '丢失或拾获地点',
        },
        color: {
          type: Type.STRING,
          description: '颜色，如 黑色、白色、银色、蓝色',
        },
        category: {
          type: Type.STRING,
          description: '物品分类，如 数码电子、证件卡类、水杯雨伞、箱包服饰、图书文具、钥匙配饰、运动生活',
        },
      },
      required: ['item_type', 'description'],
    },
  },
  {
    name: 'draft_publish_form',
    description:
      '将用户的口语化描述整理为结构化的失物/拾物发布草稿，前端会自动渲染「一键填入发布页」卡片。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        item_type: {
          type: Type.STRING,
          enum: ['lost', 'found'],
          description: 'lost 表示寻物帖，found 表示拾物招领帖',
        },
        title: { type: Type.STRING, description: '简明规范的帖子标题（20字以内）' },
        description: { type: Type.STRING, description: '完整的物品外观特征、丢失/拾获经过描述' },
        campus_category: {
          type: Type.STRING,
          description: '校园标准分类：数码电子、证件卡类、水杯雨伞、箱包服饰、图书文具、钥匙配饰、运动生活',
        },
        color: { type: Type.STRING, description: '主要颜色' },
        brand: { type: Type.STRING, description: '品牌（如有）' },
        location_area: {
          type: Type.STRING,
          description: '校园主区域：图书馆、1号教学楼、2号教学楼、3号教学楼、宿舍楼、食堂、操场、体育馆、实验楼、校门口、其他',
        },
        location_detail: { type: Type.STRING, description: '具体楼层、教室号或位置细节' },
        reward_amount: { type: Type.INTEGER, description: '悬赏金额（元），仅失物帖有效，默认 0' },
        verification_question: {
          type: Type.STRING,
          description: '防冒领核验问题（例如询问贴纸细节、蓝牙名、卡号尾号等）',
        },
      },
      required: ['item_type', 'title', 'description', 'campus_category', 'location_area'],
    },
  },
  {
    name: 'get_user_status',
    description:
      '查询当前登录用户的发帖记录、认领审核进度、交接码可见状态、高分配对线索以及校园钱包余额。',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'get_campus_stats',
    description:
      '统计当前全校失物招领总数、寻物/拾物分布、已归还找回率、高频丢物区域 TOP 5、高频分类分布及云端 AI 识别模型栈信息。',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
];

function inferCategoryFromText(text: string): CampusCategory {
  const t = (text || '').toLowerCase();
  if (/电脑|macbook|ipad|iphone|手机|耳机|airpods|充电宝|u盘|鼠标|键盘|平板/.test(t)) return '数码电子';
  if (/校园卡|一卡通|学生证|身份证|银行卡|借记卡|信用卡|门禁卡/.test(t)) return '证件卡类';
  if (/水杯|保温杯|杯子|雨伞|晴雨伞|水壶/.test(t)) return '水杯雨伞';
  if (/书包|双肩包|背包|帆布包|钱包|卡包|外套|衣服|帽/.test(t)) return '箱包服饰';
  if (/笔记本|教材|课本|书|笔袋|文具|钢笔|计算器/.test(t)) return '图书文具';
  if (/钥匙|眼镜|手表|手链|配饰|吊坠/.test(t)) return '钥匙配饰';
  if (/篮球|羽毛球|网球|乒乓球|运动|拍/.test(t)) return '运动生活';
  return 'unknown';
}

function normalizeCategory(raw: unknown, fallbackText: string): CampusCategory {
  const s = String(raw || '').trim();
  if (VALID_CATEGORY_VALUES.includes(s as CampusCategory) && s !== 'unknown') {
    return s as CampusCategory;
  }
  return inferCategoryFromText(`${s} ${fallbackText}`);
}

function normalizeLocationArea(raw: unknown, fallbackText = ''): CampusLocationArea {
  const combined = `${String(raw || '')} ${fallbackText}`.trim();
  for (const area of VALID_LOCATION_AREAS) {
    if (combined.includes(area)) {
      return area as CampusLocationArea;
    }
  }
  if (/一教|第一教学楼/.test(combined)) return '1号教学楼';
  if (/二教|第二教学楼/.test(combined)) return '2号教学楼';
  if (/三教|第三教学楼/.test(combined)) return '3号教学楼';
  if (/宿舍|竹园|松园|梅园|寝室/.test(combined)) return '宿舍楼';
  if (/食堂|餐厅|一食堂|二食堂/.test(combined)) return '食堂';
  if (/图书/.test(combined)) return '图书馆';
  if (/体育馆/.test(combined)) return '体育馆';
  if (/操场|田径/.test(combined)) return '操场';
  if (/实验/.test(combined)) return '实验楼';
  if (/校门|南门|北门|东门|西门/.test(combined)) return '校门口';
  return '其他';
}

function toolSearchCampusItems(
  snapshot: LiveCampusSnapshot,
  args: Record<string, unknown>
): { result: Record<string, unknown>; cards: LostFoundItem[]; summary: string } {
  const query = String(args.query || '').trim();
  const itemType = String(args.item_type || 'all');
  const category = String(args.category || '').trim();
  const locationArea = String(args.location_area || '').trim();

  const qTokens = extractSemanticTokens({ description: query });
  const qColors = extractColors(query);
  const qBrands = extractBrands(query);
  const qLower = query.toLowerCase();

  const scored: Array<{ score: number; item: LostFoundItem }> = [];

  for (const item of snapshot.items) {
    if (item.status === 'delisted' || item.status === 'returned') continue;
    if (itemType === 'lost' || itemType === 'found') {
      if (item.type !== itemType) continue;
    }
    if (category && category !== 'all' && category !== '全部') {
      if (!item.campusCategory.includes(category) && !category.includes(item.campusCategory)) {
        continue;
      }
    }
    if (locationArea && locationArea !== 'all' && locationArea !== '全部') {
      const areaNorm = normalizeLocationArea(locationArea);
      const itemLoc = `${item.locationArea || ''} ${item.location || ''}`;
      if (!itemLoc.includes(locationArea) && !itemLoc.includes(areaNorm)) {
        continue;
      }
    }

    const hay = `${item.title} ${item.description} ${item.campusCategory} ${item.location} ${item.color || ''} ${item.brand || ''} ${(item.keywords || []).join(' ')}`.toLowerCase();
    let score = 0;

    if (!qLower) {
      score = 10;
    } else {
      if (hay.includes(qLower)) score += 45;
      for (const tok of qTokens) {
        if (hay.includes(tok.toLowerCase())) score += 14;
      }
      for (const c of qColors) {
        if (hay.includes(c.toLowerCase()) || (item.color || '').includes(c)) score += 12;
      }
      for (const b of qBrands) {
        if (hay.includes(b.toLowerCase()) || (item.brand || '').toLowerCase().includes(b.toLowerCase())) {
          score += 18;
        }
      }
      // Fallback partial char overlap for short Chinese queries
      if (score === 0 && qLower.length >= 2) {
        let hitChars = 0;
        for (const ch of qLower.replace(/\s+/g, '')) {
          if (hay.includes(ch)) hitChars += 1;
        }
        if (hitChars >= Math.max(2, Math.floor(qLower.length * 0.6))) {
          score += hitChars * 4;
        }
      }
    }

    if (score > 0) {
      scored.push({ score, item });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const topItems = scored.slice(0, 5).map((s) => s.item);

  return {
    result: {
      totalMatched: scored.length,
      items: topItems.map((it) => ({
        id: it.id,
        type: it.type,
        title: it.title,
        campusCategory: it.campusCategory,
        color: it.color,
        brand: it.brand,
        location: it.location,
        eventTime: it.eventTime,
        rewardAmount: it.rewardAmount || 0,
        status: it.status,
        description: it.description.slice(0, 120),
      })),
    },
    cards: topItems,
    summary: `检索关键词「${query || '全部'}」，命中 ${scored.length} 条实时在库记录`,
  };
}

async function toolMatchItemDescription(
  ai: GoogleGenAI,
  snapshot: LiveCampusSnapshot,
  args: Record<string, unknown>
): Promise<{ result: Record<string, unknown>; cards: LostFoundItem[]; summary: string }> {
  const userType = args.item_type === 'found' ? 'found' : 'lost';
  const targetType: 'lost' | 'found' = userType === 'lost' ? 'found' : 'lost';
  const description = String(args.description || '').trim();
  const location = String(args.location || '').trim();
  const color = String(args.color || '').trim() || extractColors(description)[0] || '';
  const brand = extractBrands(description)[0] || '';
  const category = normalizeCategory(args.category, description);
  const locArea = normalizeLocationArea(location, description);

  const syntheticItem: LostFoundItem = {
    id: 'agent_query_tmp',
    type: userType,
    title: description.slice(0, 32) || `${color}${category}`,
    description,
    campusCategory: category,
    color: color || '未知',
    brand,
    quantity: 1,
    location: location || locArea,
    locationArea: locArea,
    locationDetail: location,
    eventTime: new Date().toISOString().slice(0, 16),
    imageUrl: '',
    keywords: extractSemanticTokens({ description: `${description} ${location}` }),
    ownerUid: 'agent_tmp',
    ownerName: '查询用户',
    ownerEmail: '',
    status: 'open',
    createdAt: new Date().toISOString(),
  };

  // 1. Run real cross-modal Text-to-Image RAG using gemini-embedding-2
  const crossModalQuery = [category, color, brand, description, location]
    .filter(Boolean)
    .join(' ');
  const visualHits = await campusRagService.crossModalTextToImageSearch({
    ai,
    items: snapshot.items,
    embeddings: snapshot.embeddings,
    query: crossModalQuery,
    topK: 6,
    itemType: targetType,
  });
  const visualSimByItemId = new Map<string, number>(
    visualHits.map((h) => [h.item.id, h.visualSimilarity])
  );

  // 2. Combine 7D Rule Scoring + Cross-Modal Visual Similarity
  const targetItems = snapshot.items.filter(
    (it) => it.type === targetType && it.status !== 'delisted' && it.status !== 'returned'
  );

  const ranked: Array<{
    combinedScore: number;
    ruleScore7D: number;
    visualSim: number;
    conflicts: string[];
    explanation: string;
    item: LostFoundItem;
  }> = [];

  for (const candidate of targetItems) {
    const lost = userType === 'lost' ? syntheticItem : candidate;
    const found = userType === 'lost' ? candidate : syntheticItem;
    const evalRes = evaluateCandidatePair(
      lost,
      found,
      undefined,
      undefined,
      ['category_family', 'text_keyword'],
      DEFAULT_MATCHING_CONFIG,
      'rule_7d'
    );
    const visualSim = visualSimByItemId.get(candidate.id) || 0;
    const combinedScore =
      visualSim > 0
        ? Number(Math.min(100, evalRes.ruleScore7D * 0.65 + visualSim * 0.35).toFixed(1))
        : evalRes.ruleScore7D;

    if (combinedScore >= 32 || visualSim >= 55) {
      ranked.push({
        combinedScore,
        ruleScore7D: evalRes.ruleScore7D,
        visualSim,
        conflicts: evalRes.conflictReasons,
        explanation: evalRes.explanationSummary,
        item: candidate,
      });
    }
  }

  ranked.sort((a, b) => b.combinedScore - a.combinedScore);
  const topRanked = ranked.slice(0, 4);

  return {
    result: {
      searchedPool: targetType === 'found' ? '拾物招领库' : '失物求助库',
      crossModalEmbeddingUsed: visualHits.length > 0,
      crossModalModel: EMBEDDING_MODEL_VERSION,
      matchedCount: topRanked.length,
      candidates: topRanked.map((r) => ({
        id: r.item.id,
        type: r.item.type,
        title: r.item.title,
        location: r.item.location,
        eventTime: r.item.eventTime,
        combinedScore: r.combinedScore,
        ruleScore7D: r.ruleScore7D,
        crossModalVisualSimilarity: r.visualSim,
        conflicts: r.conflicts,
        explanation: r.explanation,
      })),
    },
    cards: topRanked.map((r) => r.item),
    summary: `7 维规则 + ${EMBEDDING_MODEL_VERSION} 跨模态文搜图匹配，找到 ${topRanked.length} 条疑似${
      targetType === 'found' ? '拾物' : '失物'
    }线索`,
  };
}

function toolDraftPublishForm(
  args: Record<string, unknown>
): { result: Record<string, unknown>; draft: AgentPublishDraftPayload; summary: string } {
  const itemType: 'lost' | 'found' = args.item_type === 'found' ? 'found' : 'lost';
  const title = String(args.title || '').trim().slice(0, 40) || (itemType === 'lost' ? '寻物启事' : '拾物招领');
  const description = String(args.description || '').trim().slice(0, 400);
  const campusCategory = normalizeCategory(args.campus_category, `${title} ${description}`);
  const locationArea = normalizeLocationArea(args.location_area, description);
  const locationDetail = String(args.location_detail || '').trim().slice(0, 60);
  const color = String(args.color || '').trim() || extractColors(`${title} ${description}`)[0] || '';
  const brand = String(args.brand || '').trim() || extractBrands(`${title} ${description}`)[0] || '';
  const rawReward = Number(args.reward_amount || 0);
  const rewardAmount =
    itemType === 'lost' && Number.isFinite(rawReward) && rawReward > 0
      ? Math.min(500, Math.round(rawReward))
      : 0;
  const verificationQuestion =
    String(args.verification_question || '').trim().slice(0, 120) ||
    (itemType === 'lost'
      ? '请描述拾获物品的外观细节、贴纸或特有标记以核验'
      : '请描述物品独有特征（如贴纸、划痕、内部物品或卡号尾号）以防冒领');

  const draft: AgentPublishDraftPayload = {
    type: itemType,
    title,
    description,
    campusCategory,
    color,
    brand,
    locationArea,
    locationDetail,
    rewardAmount,
    verificationQuestion,
  };

  return {
    result: {
      ok: true,
      draft,
      instruction: '前端已渲染「一键填入发布页」卡片，请引导用户核对草稿并点击按钮跳转发布页上传实拍图。',
    },
    draft,
    summary: `生成结构化${itemType === 'lost' ? '寻物' : '招领'}草稿：《${title}》`,
  };
}

function toolGetUserStatus(
  snapshot: LiveCampusSnapshot,
  currentUser: Partial<UserProfile>
): { result: Record<string, unknown>; cards: LostFoundItem[]; summary: string } {
  const uid = String(currentUser.uid || '').trim();
  if (!uid || uid === 'guest') {
    return {
      result: {
        authenticated: false,
        message: '用户当前尚未登录，请先登录后再查询个人发帖、认领进度与校园钱包余额。',
      },
      cards: [],
      summary: '当前为未登录访客，提示用户先登录',
    };
  }
  const userProfile = snapshot.users.find((u) => u.uid === uid) || currentUser;

  const myItems = snapshot.items
    .filter((i) => i.ownerUid === uid && i.status !== 'delisted')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const itemById = new Map(snapshot.items.map((i) => [i.id, i]));
  const myClaims: Array<Record<string, unknown>> = [];

  for (const c of [...snapshot.claims].sort((a, b) => b.createdAt.localeCompare(a.createdAt))) {
    const it = itemById.get(c.itemId);
    const roles = resolveClaimRoleActors(c, it);
    const isParticipant =
      uid === c.claimantUid ||
      uid === roles.loserUid ||
      uid === roles.finderUid ||
      userProfile.role === 'admin';
    if (!isParticipant) continue;

    // P0-2 Strict Voucher Isolation: handoverCode is ONLY visible to loserUid when approved_handover
    const canSeeCode = c.status === 'approved_handover' && uid === roles.loserUid;
    const handoverMode = c.handoverMode || (roles.finderUid === 'admin_shx614519' ? 'service_center' : 'self_handover');
    myClaims.push({
      claimId: c.id,
      itemTitle: c.itemTitle || it?.title || c.itemId,
      status: c.status,
      claimType: roles.claimType,
      handoverMode,
      meetingNote: c.meetingNote || null,
      reviewNote: c.reviewNote || null,
      handoverCodeVisibleToYou: canSeeCode ? c.handoverCode : null,
      handoverGuidance:
        c.status === 'approved_handover'
          ? canSeeCode
            ? handoverMode === 'service_center'
              ? '您是失主，请前往行政楼 105 室失物招领服务中心，出示 6 位交接码找苏老师核销领取'
              : '您是失主，请与对方同学约定校内当面交付，查验无误后出示 6 位交接码给拾主核销'
            : handoverMode === 'service_center'
            ? '双方已选择服务中心代管领取，放至行政楼 105 室后由苏老师或拾主输入失主 6 位交接码核销'
            : '对方已确认交接，请与失主私信约定当面交付，核对并输入失主出示的 6 位交接码完成归还'
          : c.status === 'pending_review'
          ? '可先私信联系对方同学核对特征并商量自行当面交接，或选择寄存服务中心领取（无需等待管理员审核）'
          : null,
    });
  }

  const myItemIds = new Set(myItems.map((i) => i.id));
  const highMatches: Array<Record<string, unknown>> = [];
  for (const m of [...snapshot.matches].sort((a, b) => b.totalScore - a.totalScore)) {
    if (m.status === 'excluded' || m.totalScore < DEFAULT_MATCHING_CONFIG.decisionThreshold) {
      continue;
    }
    if (myItemIds.has(m.lostItemId) || myItemIds.has(m.foundItemId)) {
      const otherId = myItemIds.has(m.lostItemId) ? m.foundItemId : m.lostItemId;
      const other = itemById.get(otherId);
      if (other && other.status !== 'returned' && other.status !== 'delisted') {
        highMatches.push({
          matchId: m.id,
          score: m.totalScore,
          status: m.status,
          matchedItemTitle: other.title,
          matchedItemLocation: other.location,
        });
      }
    }
  }

  return {
    result: {
      displayName: userProfile.displayName || '同学',
      role: userProfile.role || 'student',
      walletBalance: typeof userProfile.walletBalance === 'number' ? userProfile.walletBalance : 85,
      myPostsCount: myItems.length,
      myPosts: myItems.slice(0, 5).map((i) => ({
        id: i.id,
        type: i.type,
        title: i.title,
        status: i.status,
        location: i.location,
      })),
      myClaims: myClaims.slice(0, 5),
      myHighScoreMatches: highMatches.slice(0, 4),
    },
    cards: myItems.slice(0, 3),
    summary: `查询到 ${myItems.length} 条发帖、${myClaims.length} 条认领记录与 ${highMatches.length} 条高分配对`,
  };
}

function toolGetCampusStats(
  snapshot: LiveCampusSnapshot
): { result: Record<string, unknown>; summary: string } {
  const active = snapshot.items.filter((i) => i.status !== 'delisted');
  const lostCount = active.filter((i) => i.type === 'lost').length;
  const foundCount = active.filter((i) => i.type === 'found').length;
  const returnedCount = active.filter((i) => i.status === 'returned').length;

  const areaCounts = new Map<string, number>();
  const categoryCounts = new Map<string, number>();
  for (const it of active) {
    const area = (it.locationArea || it.location.split('·')[0] || '其他').trim();
    areaCounts.set(area, (areaCounts.get(area) || 0) + 1);
    const cat = it.campusCategory || '其他物品';
    categoryCounts.set(cat, (categoryCounts.get(cat) || 0) + 1);
  }

  const topLocations = Array.from(areaCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([area, count]) => ({ area, count }));

  const topCategories = Array.from(categoryCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([category, count]) => ({ category, count }));

  return {
    result: {
      totalActiveItems: active.length,
      lostCount,
      foundCount,
      returnedCount,
      recoveryRatePercent: Number(((returnedCount / Math.max(1, active.length)) * 100).toFixed(1)),
      topLocations,
      topCategories,
      cachedImageEmbeddingsCount: snapshot.embeddings.length,
      cloudAiStack: {
        visionAndAgentModel: GEMINI_MODEL,
        recognitionVersion: RECOGNITION_MODEL_VERSION,
        multimodalEmbeddingModel: EMBEDDING_MODEL_VERSION,
        embeddingDimension: 3072,
        ragKnowledgeDocsCount: campusRagService.getStatus().documentsCount,
      },
    },
    summary: `统计全校 ${active.length} 条有效失物招领数据及高频区域分布`,
  };
}

export function getAgentStatusPayload(): Record<string, unknown> {
  const configured = Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY');
  const ragStatus = campusRagService.getStatus();
  return {
    ok: true,
    configured,
    provider: 'google-gemini',
    model: GEMINI_MODEL,
    embeddingModel: EMBEDDING_MODEL_VERSION,
    toolCalling: true,
    ragDocumentsCount: ragStatus.documentsCount,
    ragIndexType: ragStatus.indexType,
    ragCategories: ragStatus.categories,
    tools: AGENT_FUNCTION_DECLARATIONS.map((d) => d.name),
  };
}

export interface AgentStreamCallbacks {
  onStatus?: (statusText: string) => void;
  onMeta?: (meta: {
    ragSources: RetrievedKnowledgeHit[];
    recommendedItems: LostFoundItem[];
    publishDraft: AgentPublishDraftPayload | null;
    toolTraces: AgentToolTrace[];
  }) => void;
  onDelta?: (deltaText: string) => void;
}

function describeToolStatus(fnNames: string[]): string {
  if (fnNames.includes('match_item_description') || fnNames.includes('search_campus_items')) {
    return '正在检索校内在库失物与拾物线索...';
  }
  if (fnNames.includes('retrieve_campus_knowledge')) {
    return '正在查询校园失物招领服务指南...';
  }
  if (fnNames.includes('draft_publish_form')) {
    return '正在为你整理发布草稿...';
  }
  if (fnNames.includes('get_user_status')) {
    return '正在查询你的发帖与认领进度...';
  }
  if (fnNames.includes('get_campus_stats')) {
    return '正在统计校内近期寻物热点...';
  }
  return '正在查询相关信息...';
}

export async function runCampusAgentChat(params: {
  ai: GoogleGenAI;
  messages: AgentChatMessageInput[];
  currentUser: Partial<UserProfile>;
  snapshot: LiveCampusSnapshot;
  callbacks?: AgentStreamCallbacks;
}): Promise<AgentChatResult> {
  const { ai, messages, currentUser, snapshot, callbacks } = params;
  const t0 = performance.now();

  if (!process.env.GEMINI_API_KEY || process.env.GEMINI_API_KEY === 'MY_GEMINI_API_KEY') {
    throw new AgentServiceError('AI 助手服务未配置（缺少 GEMINI_API_KEY），请联系管理员配置后再试。', 503);
  }

  const sanitizedMessages = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && typeof m.content === 'string' && m.content.trim().length > 0)
    .slice(-12)
    .map((m) => ({
      role: m.role === 'assistant' ? ('model' as const) : ('user' as const),
      content: m.content.trim().slice(0, 2000),
    }));

  if (sanitizedMessages.length === 0) {
    throw new AgentServiceError('请输入有效的对话内容。', 400);
  }

  const contents: Content[] = sanitizedMessages.map((m) => ({
    role: m.role,
    parts: [{ text: m.content }],
  }));

  const userContextNote = `\n当前登录用户：${currentUser.displayName || '同学'}（UID: ${
    currentUser.uid || 'guest'
  }，角色：${currentUser.role || 'student'}）。`;

  const toolTraces: AgentToolTrace[] = [];
  const collectedCards = new Map<string, LostFoundItem>();
  const collectedRagSources = new Map<string, RetrievedKnowledgeHit>();
  let latestPublishDraft: AgentPublishDraftPayload | null = null;
  let finalReplyText = '';

  const buildCurrentMeta = () => ({
    ragSources: Array.from(collectedRagSources.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, 4),
    recommendedItems: Array.from(collectedCards.values()).slice(0, 5),
    publishDraft: latestPublishDraft,
    toolTraces: [...toolTraces],
  });

  try {
    // Up to 3 tool-calling rounds + 1 final synthesis call
    for (let round = 0; round < 4; round++) {
      if (callbacks) {
        const stream = await ai.models.generateContentStream({
          model: GEMINI_MODEL,
          contents,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            systemInstruction: SYSTEM_PROMPT + userContextNote,
            tools: [{ functionDeclarations: AGENT_FUNCTION_DECLARATIONS }],
          },
        });

        const roundModelParts: NonNullable<Content['parts']> = [];
        const roundFunctionCalls: Array<{
          id?: string;
          name?: string;
          args?: Record<string, unknown>;
        }> = [];
        let roundText = '';

        for await (const chunk of stream) {
          const candParts = chunk.candidates?.[0]?.content?.parts;
          if (Array.isArray(candParts) && candParts.length > 0) {
            for (const part of candParts) {
              roundModelParts.push(part);
              if (part.functionCall) {
                roundFunctionCalls.push({
                  id: part.functionCall.id,
                  name: part.functionCall.name,
                  args: (part.functionCall.args || {}) as Record<string, unknown>,
                });
              }
              if (typeof part.text === 'string' && part.text.length > 0 && !(part as { thought?: boolean }).thought) {
                roundText += part.text;
                callbacks.onDelta?.(part.text);
              }
            }
          } else if (typeof chunk.text === 'string' && chunk.text.length > 0) {
            roundModelParts.push({ text: chunk.text });
            roundText += chunk.text;
            callbacks.onDelta?.(chunk.text);
          }
        }

        if (roundText) {
          finalReplyText = finalReplyText ? `${finalReplyText}\n${roundText}` : roundText;
        }

        if (roundFunctionCalls.length === 0) {
          finalReplyText = finalReplyText.trim();
          break;
        }

        if (roundModelParts.length > 0) {
          contents.push({
            role: 'model',
            parts: roundModelParts,
          });
        }

        callbacks.onStatus?.(
          describeToolStatus(roundFunctionCalls.map((c) => c.name || ''))
        );

        const executedBatch = await Promise.all(
          roundFunctionCalls.map(async (call) => {
            const fnName = call.name || '';
            const fnArgs = (call.args || {}) as Record<string, unknown>;
            const tTool = performance.now();

            let toolResult: Record<string, unknown> = { error: `未知工具: ${fnName}` };
            let summary = `执行工具 ${fnName}`;

            if (fnName === 'retrieve_campus_knowledge') {
              const hits = campusRagService.retrieveKnowledge(
                String(fnArgs.query || ''),
                Number(fnArgs.top_k || 3)
              );
              for (const h of hits) {
                const prev = collectedRagSources.get(h.id);
                if (!prev || h.score > prev.score) {
                  collectedRagSources.set(h.id, h);
                }
              }
              toolResult = {
                query: String(fnArgs.query || ''),
                hitsCount: hits.length,
                documents: hits,
              };
              summary = `检索校园 RAG 知识库，命中 ${hits.length} 条权威条款`;
            } else if (fnName === 'search_campus_items') {
              const res = toolSearchCampusItems(snapshot, fnArgs);
              toolResult = res.result;
              summary = res.summary;
              for (const card of res.cards) collectedCards.set(card.id, card);
            } else if (fnName === 'match_item_description') {
              const res = await toolMatchItemDescription(ai, snapshot, fnArgs);
              toolResult = res.result;
              summary = res.summary;
              for (const card of res.cards) collectedCards.set(card.id, card);
            } else if (fnName === 'draft_publish_form') {
              const res = toolDraftPublishForm(fnArgs);
              toolResult = res.result;
              summary = res.summary;
              latestPublishDraft = res.draft;
            } else if (fnName === 'get_user_status') {
              const res = toolGetUserStatus(snapshot, currentUser);
              toolResult = res.result;
              summary = res.summary;
              for (const card of res.cards) collectedCards.set(card.id, card);
            } else if (fnName === 'get_campus_stats') {
              const res = toolGetCampusStats(snapshot);
              toolResult = res.result;
              summary = res.summary;
            }

            return {
              trace: {
                tool: fnName,
                summary,
                latencyMs: Math.max(1, Math.round(performance.now() - tTool)),
              },
              responsePart: {
                functionResponse: {
                  ...(call.id ? { id: call.id } : {}),
                  name: fnName,
                  response: toolResult,
                },
              },
            };
          })
        );

        for (const item of executedBatch) {
          toolTraces.push(item.trace);
        }

        // Push structured cards & RAG references immediately before the synthesis round streams
        callbacks.onMeta?.(buildCurrentMeta());
        callbacks.onStatus?.('正在生成回复...');

        contents.push({
          role: 'user',
          parts: executedBatch.map((x) => x.responsePart),
        });
      } else {
        const response = await ai.models.generateContent({
          model: GEMINI_MODEL,
          contents,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            systemInstruction: SYSTEM_PROMPT + userContextNote,
            tools: [{ functionDeclarations: AGENT_FUNCTION_DECLARATIONS }],
          },
        });

        const functionCalls = response.functionCalls;
        if (!functionCalls || functionCalls.length === 0) {
          finalReplyText = (response.text || '').trim();
          break;
        }

        const modelContent = response.candidates?.[0]?.content;
        if (modelContent) {
          contents.push(modelContent);
        }

        const executedBatch = await Promise.all(
          functionCalls.map(async (call) => {
            const fnName = call.name || '';
            const fnArgs = (call.args || {}) as Record<string, unknown>;
            const tTool = performance.now();

            let toolResult: Record<string, unknown> = { error: `未知工具: ${fnName}` };
            let summary = `执行工具 ${fnName}`;

            if (fnName === 'retrieve_campus_knowledge') {
              const hits = campusRagService.retrieveKnowledge(
                String(fnArgs.query || ''),
                Number(fnArgs.top_k || 3)
              );
              for (const h of hits) {
                const prev = collectedRagSources.get(h.id);
                if (!prev || h.score > prev.score) {
                  collectedRagSources.set(h.id, h);
                }
              }
              toolResult = {
                query: String(fnArgs.query || ''),
                hitsCount: hits.length,
                documents: hits,
              };
              summary = `检索校园 RAG 知识库，命中 ${hits.length} 条权威条款`;
            } else if (fnName === 'search_campus_items') {
              const res = toolSearchCampusItems(snapshot, fnArgs);
              toolResult = res.result;
              summary = res.summary;
              for (const card of res.cards) collectedCards.set(card.id, card);
            } else if (fnName === 'match_item_description') {
              const res = await toolMatchItemDescription(ai, snapshot, fnArgs);
              toolResult = res.result;
              summary = res.summary;
              for (const card of res.cards) collectedCards.set(card.id, card);
            } else if (fnName === 'draft_publish_form') {
              const res = toolDraftPublishForm(fnArgs);
              toolResult = res.result;
              summary = res.summary;
              latestPublishDraft = res.draft;
            } else if (fnName === 'get_user_status') {
              const res = toolGetUserStatus(snapshot, currentUser);
              toolResult = res.result;
              summary = res.summary;
              for (const card of res.cards) collectedCards.set(card.id, card);
            } else if (fnName === 'get_campus_stats') {
              const res = toolGetCampusStats(snapshot);
              toolResult = res.result;
              summary = res.summary;
            }

            return {
              trace: {
                tool: fnName,
                summary,
                latencyMs: Math.max(1, Math.round(performance.now() - tTool)),
              },
              responsePart: {
                functionResponse: {
                  ...(call.id ? { id: call.id } : {}),
                  name: fnName,
                  response: toolResult,
                },
              },
            };
          })
        );

        for (const item of executedBatch) {
          toolTraces.push(item.trace);
        }

        contents.push({
          role: 'user',
          parts: executedBatch.map((x) => x.responsePart),
        });

        if (round === 3 && !finalReplyText) {
          finalReplyText = (response.text || '').trim();
        }
      }
    }
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const status =
      typeof (err as { status?: number })?.status === 'number' &&
      (err as { status: number }).status >= 400 &&
      (err as { status: number }).status < 600
        ? (err as { status: number }).status
        : 502;
    console.error('[AgentService] Gemini tool-calling error:', errMsg);
    throw new AgentServiceError(`AI 助手请求失败 (${GEMINI_MODEL}): ${errMsg}`, status);
  }

  const finalMeta = buildCurrentMeta();
  const fallbackText = '已完成知识库检索与工具查询，请查看下方生成的关联结果。';
  if (!finalReplyText && callbacks) {
    callbacks.onDelta?.(fallbackText);
  }

  return {
    reply: finalReplyText || fallbackText,
    provider: 'google-gemini',
    model: GEMINI_MODEL,
    toolTraces: finalMeta.toolTraces,
    ragSources: finalMeta.ragSources,
    recommendedItems: finalMeta.recommendedItems,
    publishDraft: finalMeta.publishDraft,
    latencyMs: Math.max(1, Math.round(performance.now() - t0)),
  };
}
