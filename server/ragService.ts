/**
 * Hybrid RAG Service (Campus Policy Knowledge Base + Cross-Modal Text-to-Image Vector RAG)
 *
 * 1. Domain Knowledge Base RAG:
 *    - Loads 10 structured campus lost-and-found policy & service guide chunks from server/data/campus_knowledge_base.json
 *    - Indexes chunks using TF-IDF over character n-grams (1..3, word-boundary padded, sublinear TF, L2-normalized)
 *      for zero-dependency Chinese + English bilingual retrieval
 * 2. Cross-Modal Text-to-Image Vector RAG:
 *    - Encodes natural-language queries with `gemini-embedding-2` (3072D L2-normalized vector)
 *      into the exact multimodal vector space used by Firestore `image_embeddings`
 *    - Computes cosine similarity against active items' cached embeddings to surface visually matching posts
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { GoogleGenAI } from '@google/genai';
import {
  EMBEDDING_MODEL_VERSION,
  type ImageEmbedding,
  type LostFoundItem,
} from '../src/types/models.ts';
import { l2Normalize, rawCosineSimilarity } from '../src/services/matchingEngine.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface KnowledgeDocument {
  id: string;
  category: string;
  title: string;
  source: string;
  content: string;
}

export interface RetrievedKnowledgeHit extends KnowledgeDocument {
  score: number;
  retrievalMethod: string;
}

export interface CrossModalVisualHit {
  item: LostFoundItem;
  visualSimilarity: number;
  rawCosine: number;
  retrievalMethod: string;
}

/**
 * Extract character n-grams (1..3) with word boundary padding (approximating sklearn char_wb 1..3)
 * for accurate Chinese & English substring/keyword matching.
 */
function extractCharNgrams(rawText: string): string[] {
  const normalized = (rawText || '')
    .toLowerCase()
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[，。！？、；：（）()【】《》“”"'.,!?;:/\\|·\-_]+/g, ' ')
    .trim();
  if (!normalized) return [];

  const tokens = normalized.split(/\s+/).filter(Boolean);
  const grams: string[] = [];
  for (const token of tokens) {
    const padded = ` ${token} `;
    for (let n = 1; n <= 3; n++) {
      if (padded.length < n) continue;
      for (let i = 0; i <= padded.length - n; i++) {
        const gram = padded.slice(i, i + n);
        if (gram.trim().length > 0) {
          grams.push(gram);
        }
      }
    }
  }
  return grams;
}

interface SparseTfIdfVector {
  weights: Map<string, number>;
  norm: number;
}

export class CampusRagService {
  private readonly documents: KnowledgeDocument[] = [];
  private readonly idfMap = new Map<string, number>();
  private readonly docVectors: SparseTfIdfVector[] = [];
  private readonly textEmbeddingCache = new Map<string, number[]>();

  constructor() {
    this.loadAndIndexKnowledgeBase();
  }

  private loadAndIndexKnowledgeBase(): void {
    const kbPath = path.join(__dirname, 'data', 'campus_knowledge_base.json');
    if (!fs.existsSync(kbPath)) {
      console.warn('[CampusRagService] Knowledge base file not found:', kbPath);
      return;
    }

    const parsed = JSON.parse(fs.readFileSync(kbPath, 'utf-8')) as KnowledgeDocument[];
    if (!Array.isArray(parsed)) return;

    this.documents.splice(0, this.documents.length, ...parsed);
    const numDocs = this.documents.length;
    if (numDocs === 0) return;

    // 1. Compute term frequencies per document and document frequencies across corpus
    const docTfMaps: Map<string, number>[] = [];
    const dfMap = new Map<string, number>();

    for (const doc of this.documents) {
      // Repeat category and title for stronger field salience (matches source branch corpus weighting)
      const corpusText = `${doc.category} ${doc.title} ${doc.title} ${doc.content} ${doc.source}`;
      const grams = extractCharNgrams(corpusText);
      const tfMap = new Map<string, number>();
      for (const g of grams) {
        tfMap.set(g, (tfMap.get(g) || 0) + 1);
      }
      docTfMaps.push(tfMap);
      for (const term of tfMap.keys()) {
        dfMap.set(term, (dfMap.get(term) || 0) + 1);
      }
    }

    // 2. Smooth IDF: log((1 + N) / (1 + df)) + 1 (matches sklearn TfidfVectorizer smooth_idf=True)
    this.idfMap.clear();
    for (const [term, df] of dfMap.entries()) {
      this.idfMap.set(term, Math.log((1 + numDocs) / (1 + df)) + 1);
    }

    // 3. Sublinear TF-IDF vectors with L2 norm
    this.docVectors.length = 0;
    for (const tfMap of docTfMaps) {
      const weights = new Map<string, number>();
      let sumSq = 0;
      for (const [term, tf] of tfMap.entries()) {
        const idf = this.idfMap.get(term);
        if (!idf) continue;
        const w = (1 + Math.log(tf)) * idf;
        weights.set(term, w);
        sumSq += w * w;
      }
      this.docVectors.push({ weights, norm: Math.sqrt(sumSq) || 1 });
    }
  }

  private vectorizeQuery(query: string): SparseTfIdfVector {
    const grams = extractCharNgrams(query);
    const tfMap = new Map<string, number>();
    for (const g of grams) {
      if (this.idfMap.has(g)) {
        tfMap.set(g, (tfMap.get(g) || 0) + 1);
      }
    }
    const weights = new Map<string, number>();
    let sumSq = 0;
    for (const [term, tf] of tfMap.entries()) {
      const idf = this.idfMap.get(term) || 0;
      const w = (1 + Math.log(tf)) * idf;
      weights.set(term, w);
      sumSq += w * w;
    }
    return { weights, norm: Math.sqrt(sumSq) };
  }

  public listDocuments(): KnowledgeDocument[] {
    return this.documents.map((d) => ({ ...d }));
  }

  public getStatus(): {
    documentsCount: number;
    indexType: string;
    crossModalModel: string;
    categories: string[];
  } {
    const categories = Array.from(new Set(this.documents.map((d) => d.category)));
    return {
      documentsCount: this.documents.length,
      indexType: 'TF-IDF Char N-Gram (1-3) + gemini-embedding-2 跨模态向量检索',
      crossModalModel: EMBEDDING_MODEL_VERSION,
      categories,
    };
  }

  public retrieveKnowledge(
    query: string,
    topK = 3,
    minScore = 0.04
  ): RetrievedKnowledgeHit[] {
    const q = (query || '').trim();
    if (!q || this.documents.length === 0) return [];

    const clampedK = Math.max(1, Math.min(6, Math.floor(topK || 3)));
    const qVec = this.vectorizeQuery(q);
    if (qVec.norm < 1e-12) return [];

    const scored: Array<{ idx: number; score: number }> = [];
    for (let i = 0; i < this.docVectors.length; i++) {
      const dVec = this.docVectors[i];
      let dot = 0;
      for (const [term, qWeight] of qVec.weights.entries()) {
        const dWeight = dVec.weights.get(term);
        if (dWeight !== undefined) {
          dot += qWeight * dWeight;
        }
      }
      const sim = dot / (qVec.norm * dVec.norm);
      if (sim >= minScore) {
        scored.push({ idx: i, score: sim });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, clampedK).map(({ idx, score }) => ({
      ...this.documents[idx],
      score: Number(score.toFixed(4)),
      retrievalMethod: 'tfidf_char_ngram_rag',
    }));
  }

  private async encodeQueryTextVector(
    ai: GoogleGenAI,
    query: string
  ): Promise<number[] | null> {
    const cleaned = (query || '').trim();
    if (!cleaned || !process.env.GEMINI_API_KEY) return null;

    const cacheKey = `${EMBEDDING_MODEL_VERSION}::${cleaned.toLowerCase()}`;
    const cached = this.textEmbeddingCache.get(cacheKey);
    if (cached) return cached;

    try {
      const response = await ai.models.embedContent({
        model: EMBEDDING_MODEL_VERSION,
        contents: [cleaned],
      });
      const rawValues =
        response?.embeddings?.[0]?.values ||
        (response as unknown as { embedding?: { values?: number[] } })?.embedding?.values;
      if (!Array.isArray(rawValues) || rawValues.length === 0) {
        return null;
      }
      const normalized = l2Normalize(rawValues.map((v) => Number(v)));
      // Keep bounded cache size (max 200 entries)
      if (this.textEmbeddingCache.size >= 200) {
        const oldestKey = this.textEmbeddingCache.keys().next().value;
        if (oldestKey) this.textEmbeddingCache.delete(oldestKey);
      }
      this.textEmbeddingCache.set(cacheKey, normalized);
      return normalized;
    } catch (err) {
      console.warn(
        '[CampusRagService] Cross-modal text embedding failed:',
        err instanceof Error ? err.message : String(err)
      );
      return null;
    }
  }

  /**
   * True Cross-Modal Text-to-Image Vector RAG using `gemini-embedding-2` (3072D L2-normalized vectors).
   * Compares the encoded text query vector against cached item image embeddings in Firestore.
   */
  public async crossModalTextToImageSearch(params: {
    ai: GoogleGenAI;
    items: LostFoundItem[];
    embeddings: ImageEmbedding[];
    query: string;
    topK?: number;
    itemType?: 'lost' | 'found' | 'all';
  }): Promise<CrossModalVisualHit[]> {
    const { ai, items, embeddings, query, topK = 4, itemType = 'all' } = params;
    const textVec = await this.encodeQueryTextVector(ai, query);
    if (!textVec || textVec.length === 0) return [];

    // Build lookup by itemId and imageSha256 (preferring matching vector dimension)
    const vecByItemId = new Map<string, number[]>();
    const vecBySha = new Map<string, number[]>();
    for (const emb of embeddings) {
      if (!Array.isArray(emb.vector) || emb.vector.length === 0) continue;
      if (emb.vector.length === textVec.length) {
        if (emb.itemId) vecByItemId.set(emb.itemId, emb.vector);
        if (emb.sha256) vecBySha.set(emb.sha256, emb.vector);
      }
    }

    const candidates: CrossModalVisualHit[] = [];
    for (const item of items) {
      if (item.status === 'delisted' || item.status === 'returned') continue;
      if (itemType !== 'all' && item.type !== itemType) continue;

      const imgVec =
        vecByItemId.get(item.id) ||
        (item.imageSha256 ? vecBySha.get(item.imageSha256) : undefined);
      if (!imgVec || imgVec.length !== textVec.length) continue;

      const rawCos = rawCosineSimilarity(textVec, imgVec);
      // Map raw cross-modal cosine similarity (typically 0.25..0.85 for gemini-embedding-2) to 0..100 scale
      const scaledPercent = Math.max(
        0,
        Math.min(100, Number((Math.max(0, rawCos) * 100).toFixed(1)))
      );

      candidates.push({
        item,
        visualSimilarity: scaledPercent,
        rawCosine: Number(rawCos.toFixed(4)),
        retrievalMethod: 'gemini_embedding_2_text_to_image',
      });
    }

    candidates.sort((a, b) => b.rawCosine - a.rawCosine);
    const clampedK = Math.max(1, Math.min(8, Math.floor(topK || 4)));
    return candidates.slice(0, clampedK);
  }
}

export const campusRagService = new CampusRagService();
