// Unified ABAP/RAP search using FTS5 with optional online sources
import { lookupExactDocs, searchFTS } from "./searchDb.js";
import { CONFIG } from "./config.js";
import { loadMetadata, getSourceBoosts, expandQueryTerms, getContextBoosts, getAllContextBoosts } from "./metadata.js";
import { searchSapHelp, ABAP_HELP_PRODUCTS } from "./sapHelp.js";
import { searchCommunity } from "./localDocs.js";
import { searchSoftwareHeroesContent } from "./softwareHeroes/index.js";
import { SearchResponse, SearchResult as ApiSearchResult } from "./types.js";
import { buildSemanticResults } from "./embeddingSearch.js";

export type SearchResult = {
  id: string;
  text: string;
  bm25: number;
  sourceId: string;
  path: string;
  relFile: string;
  finalScore: number;
  sourceKind: 'offline' | 'sap_help' | 'sap_community' | 'software_heroes' | 'semantic';
  // Structured citation for online (SAP Help) hits — surfaced in the MCP search result
  // metadata so the agent can cite/dedup/verify the version without a fetch round-trip.
  citation?: {
    loio?: string;
    product?: string;
    /** Pinnable release token (e.g. "2025.001") — pass back as `version` to re-pin the same release. */
    versionId?: string;
    /** Human display label of the release (e.g. "2025 FPS01 (Feb 2026)") — for showing, not filtering. */
    version?: string;
  };
  // Debug info for ranking analysis
  debug?: {
    bm25Score?: number;
    rank?: number;
    rrfScore?: number;
    boost?: number;
  };
};

export interface UnifiedSearchOptions {
  k?: number;
  includeOnline?: boolean;
  includeSamples?: boolean;
  abapFlavor?: 'standard' | 'cloud' | 'auto';
  /**
   * Optional SAP Help product-id scope (e.g. "SAP_S4HANA_ON-PREMISE", "ABAP_PLATFORM_NEW"), applied
   * ONLY to the online SAP Help leg. Takes precedence over the abapFlavor-derived product. Use it to
   * route FUNCTIONAL/config queries that abapFlavor cannot express. Copy a real value from a prior
   * result's `metadata.productId` (the scope facet, NOT the `metadata.product` display label); never
   * guess. An unknown product safely falls back to unscoped.
   */
  product?: string;
  sources?: string[];
  /**
   * Optional SAP Help docs-portal version filter (e.g. "2022.002" or bare "2022").
   * Applies ONLY to the online SAP Help source; offline docs are version-pinned by
   * submodule and unaffected. Omitted → SAP Help returns Latest (prior behaviour).
   */
  version?: string;
}

const MAX_SEARCH_RESULTS = 100;
// Bound offline work independently of the requested response length (API maximum: 100).
const OFFLINE_CANDIDATE_LIMIT = 200;
const MAX_SOURCE_FILTERS = 100;
const MAX_OPTION_STRING_LENGTH = 200;
const SEARCH_OPTION_KEYS = new Set<keyof UnifiedSearchOptions>([
  'k',
  'includeOnline',
  'includeSamples',
  'abapFlavor',
  'product',
  'sources',
  'version'
]);

/**
 * Validate untrusted search options before they reach SQLite or online search adapters.
 * Internal MCP calls are schema-validated; the legacy HTTP endpoint is not.
 */
export function normalizeUnifiedSearchOptions(input: unknown): UnifiedSearchOptions {
  if (input === undefined) {
    return { k: Math.min(Math.max(CONFIG.RETURN_K, 1), MAX_SEARCH_RESULTS) };
  }
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new TypeError('options must be an object');
  }

  const raw = input as Record<string, unknown>;
  const unsupported = Object.keys(raw).filter(
    key => !SEARCH_OPTION_KEYS.has(key as keyof UnifiedSearchOptions)
  );
  if (unsupported.length > 0) {
    throw new TypeError(`unsupported option${unsupported.length === 1 ? '' : 's'}: ${unsupported.join(', ')}`);
  }

  const requestedK = raw.k === undefined ? CONFIG.RETURN_K : raw.k;
  if (typeof requestedK !== 'number' || !Number.isFinite(requestedK) || !Number.isInteger(requestedK)) {
    throw new TypeError('k must be a finite integer');
  }

  const options: UnifiedSearchOptions = {
    k: Math.min(Math.max(requestedK, 1), MAX_SEARCH_RESULTS)
  };

  for (const key of ['includeOnline', 'includeSamples'] as const) {
    const value = raw[key];
    if (value !== undefined) {
      if (typeof value !== 'boolean') {
        throw new TypeError(`${key} must be a boolean`);
      }
      options[key] = value;
    }
  }

  if (raw.abapFlavor !== undefined) {
    if (!['standard', 'cloud', 'auto'].includes(String(raw.abapFlavor))) {
      throw new TypeError('abapFlavor must be standard, cloud, or auto');
    }
    options.abapFlavor = raw.abapFlavor as UnifiedSearchOptions['abapFlavor'];
  }

  for (const key of ['product', 'version'] as const) {
    const value = raw[key];
    if (value !== undefined) {
      if (typeof value !== 'string' || value.length > MAX_OPTION_STRING_LENGTH) {
        throw new TypeError(`${key} must be a string of at most ${MAX_OPTION_STRING_LENGTH} characters`);
      }
      options[key] = value;
    }
  }

  if (raw.sources !== undefined) {
    if (!Array.isArray(raw.sources) || raw.sources.length > MAX_SOURCE_FILTERS) {
      throw new TypeError(`sources must be an array with at most ${MAX_SOURCE_FILTERS} entries`);
    }
    if (raw.sources.some(source => typeof source !== 'string' || source.length === 0 || source.length > MAX_OPTION_STRING_LENGTH)) {
      throw new TypeError(`each source must be a non-empty string of at most ${MAX_OPTION_STRING_LENGTH} characters`);
    }
    options.sources = raw.sources as string[];
  }

  return options;
}

// Timeout constant for online sources (10 seconds)
const ONLINE_TIMEOUT_MS = CONFIG.SOFTWARE_HEROES_TIMEOUT_MS;

// RRF (Reciprocal Rank Fusion) constants
// k parameter controls how much weight early ranks get vs later ranks
// Higher k = more even weighting across ranks
const RRF_K = 60;

// Source weights for RRF fusion
const RRF_WEIGHTS = {
  offline: 1.0,        // Full weight for offline (indexed) results
  sap_help: 0.9,       // Slightly lower for SAP Help
  sap_community: 0.6,  // Lower for community (can be noisy)
  software_heroes: 0.85, // Software-Heroes (high quality ABAP/RAP tutorials)
  semantic: CONFIG.EMBEDDING_WEIGHT, // Embedding-based semantic results (opt-in; default 0)
};

/**
 * Reciprocal Rank Fusion scoring
 * RRF(rank) = 1 / (k + rank) where k=60 is standard
 * This converts rank positions to a normalized score
 */
function rrf(rank: number, k = RRF_K): number {
  return 1 / (k + rank);
}

/**
 * Canonicalize URL for deduplication
 * Strips query params that create duplicates (locale, state, version)
 */
function canonicalUrl(u: string): string {
  try {
    const url = new URL(u);
    // Remove params that create duplicate entries.
    // Stripping `version` is safe even when the caller pins a version: SAP Help filters
    // server-side, so every hit in one search shares that version — there are no
    // cross-version duplicates of the same doc to preserve. (If we ever return multiple
    // versions of one loio in a single response, revisit this.)
    url.searchParams.delete("locale");
    url.searchParams.delete("state");
    url.searchParams.delete("version");
    url.searchParams.delete("q"); // search query param
    url.search = url.searchParams.toString() ? `?${url.searchParams.toString()}` : "";
    return url.toString().toLowerCase();
  } catch {
    return u.toLowerCase();
  }
}

/**
 * Generate dedupe key based on source kind
 * - Offline: sourceId + document ID (unique within index)
 * - Online: canonical URL (strips irrelevant params)
 */
function dedupeKey(r: SearchResult): string {
  if (r.sourceKind === "offline" || r.sourceKind === "semantic") {
    // Semantic results reference the same indexed documents as offline results.
    return `offline:${r.sourceId}:${r.id}`;
  }
  // For online results, use canonical URL
  return `online:${r.sourceKind}:${canonicalUrl(r.path || r.id)}`;
}

/**
 * Detect implementation intent from query
 * Returns true if user is looking for code examples/samples
 */
function hasImplementationIntent(query: string): boolean {
  return /\b(examples?|samples?|code|implementations?|bdefs?|handlers?|behavior\s+implementation|snippets?)\b/i.test(query);
}

/**
 * Detect clean code / best practice intent from query
 */
export function hasCleanCodeIntent(query: string): boolean {
  // This source contains ABAP guidance. An explicit different language or
  // framework should not acquire an ABAP style-guide boost.
  if (!/\babap\b/i.test(query) && (
    /\b(javascript|typescript|java|python)\b/i.test(query) ||
    detectQueryContexts(query).some(context => ['ui5', 'wdi5', 'cap', 'fiori', 'fiori elements', 'ui5 tooling', 'ui5 web components'].includes(context))
  )) {
    return false;
  }
  if (/\b(clean\s*(?:code|abap)|naming\s*conventions?|best\s*practices?|style\s*guides?|coding\s*standards?)\b/i.test(query)) {
    return true;
  }
  // Preference wording only implies coding guidance when a programming topic
  // is present. A recommended BTP region or UI theme is not a style-guide query.
  return /\b(recommend(?:ed|ations?)?|prefer(?:red)?|better|cleaner|should)\b/i.test(query) &&
    /\b(methods?|class(?:es)?|variables?|loops?|inline)\b|\binternal\s+tables?\b/i.test(query);
}

/**
 * Detect if query is specifically about news/releases
 */
function hasNewsIntent(query: string): boolean {
  return /\b(news|release|update|new\s+in|what'?s\s*new)\b/i.test(query);
}

/**
 * Extract annotation patterns from query (e.g., @UI.lineItem, @ObjectModel)
 */
function extractAnnotationPatterns(query: string): string[] {
  // Match @Namespace.annotationName patterns
  const matches = query.match(/@[A-Za-z]+(\.[A-Za-z]+)?/g);
  return matches || [];
}

/**
 * Detect if query is about annotations
 */
function hasAnnotationQuery(query: string): boolean {
  return query.includes('@') || /\b(annotation)\b/i.test(query);
}

/**
 * Detect query context for contextBoosts
 * Returns matching context keys from metadata
 */
export function detectQueryContexts(query: string): string[] {
  const contexts = new Set<string>();
  const isAbapContext = /\b(abap|itab)\b|\binternal\s+tables?\b/i.test(query);

  // wdi5-related test automation queries. This has to run before generic
  // UI5/Fiori handling because wdi5 queries frequently mention UI5 controls.
  if (/\b(wdi5|wdio|webdriver|e2e|page\s*object|selector|locator|ascontrol|allcontrols|fe-testlib)\b/i.test(query)) {
    contexts.add('wdi5');
  }

  // Specific frontend terms imply UI5. Generic words such as input, table,
  // control and sample also occur in backend queries and must not select a domain.
  if (/\b(ui5|sapui5|openui5|sap\.m|sap\.ui|sap\.f|demokit|opa5|recordreplay|wdi5|wdio|wizard|button|dialog)\b/i.test(query)) {
    contexts.add('ui5');
  }

  if (/\b(ui5\s+web\s+components?|web\s+components?)\b/i.test(query)) {
    contexts.add('ui5 web components');
  }

  if (/\b(ui5\s+tooling|fiori\s+tools|ui5\s+cli|ui5\.yaml|builder|middleware)\b/i.test(query)) {
    contexts.add('ui5 tooling');
  }

  if (/\b(cap|capire|cloud\s+application\s+programming)\b/i.test(query)) {
    contexts.add('cap');
  }
  
  // RAP-related
  if (/\b(rap|behavior|bdef|eml|managed|unmanaged)\b/i.test(query)) {
    contexts.add('rap');
  }
  // CDS-related
  if (/\b(cds|annotation|@ui|view|entity)\b/i.test(query)) {
    contexts.add('cds');
  }
  // Fiori-related
  if (/\b(fiori|launchpad|flp|tile|ui5)\b/i.test(query)) {
    contexts.add('fiori');
  }
  if (/\bfiori\s+elements?\b/i.test(query)) {
    contexts.add('fiori elements');
  }
  // ABAP general
  if (isAbapContext) {
    contexts.add('abap');
  }
  if (/\b(abap\s+cloud|btp|steampunk)\b/i.test(query)) {
    contexts.add('abap cloud');
  }
  if (/\b(standard\s+abap|on-?premise|onpremise)\b/i.test(query)) {
    contexts.add('standard abap');
  }
  
  return [...contexts];
}

// Helper to extract source ID from library_id or document path
// Returns the raw source ID (e.g., 'abap-docs-standard') for boost lookups
function extractSourceId(libraryIdOrPath: string): string {
  if (libraryIdOrPath.startsWith('/')) {
    const parts = libraryIdOrPath.split('/');
    if (parts.length > 1) {
      return parts[1]; // Return raw source ID without mapping
    }
  }
  return libraryIdOrPath;
}

function normalizeSourceFilter(source: string): string {
  return source.replace(/^\/+/, '').trim();
}

// Create a promise that rejects after timeout
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Process a single online source result into SearchResult[] with RRF scoring
 * Consolidates the repeated pattern used for SAP Help, Community, and Software-Heroes
 */
function processOnlineSource(
  settled: PromiseSettledResult<SearchResponse>,
  sourceName: string,
  sourceKind: SearchResult['sourceKind'],
  rrfWeight: number,
  boost: number,
  maxResults = 10
): SearchResult[] {
  if (settled.status !== 'fulfilled') {
    const reason = (settled as PromiseRejectedResult).reason;
    console.warn(`❌ [${sourceName}] Failed or timed out:`, reason?.message || reason);
    return [];
  }

  const response = settled.value as SearchResponse;

  if (response?.error) {
    console.warn(`⚠️ [${sourceName}] ${response.error}`);
  }

  if (!response?.results || response.results.length === 0) {
    console.log(`⚠️ [${sourceName}] No results`);
    return [];
  }

  const results: SearchResult[] = response.results.slice(0, maxResults).map((r, idx) => {
    const rank = idx + 1;
    const rrfScore = rrf(rank) * rrfWeight;
    const finalScore = rrfScore * (1 + boost);

    return {
      id: r.id || `${sourceKind}-${idx}`,
      text: `${r.title || ''}\n\n${r.description || r.snippet || ''}\n\n${r.url || ''}`,
      bm25: 0,
      sourceId: sourceKind.replace(/_/g, '-'),
      path: r.url || '',
      relFile: '',
      finalScore,
      sourceKind,
      // SAP Help hits carry loio/product/versionId/version in their metadata (set by searchSapHelp);
      // preserve it as a citation so the MCP layer exposes it in the result metadata. versionId is
      // the pinnable token — without it the agent only sees the display string and can't re-pin.
      ...(sourceKind === 'sap_help' && r.metadata
        ? {
            citation: {
              loio: r.metadata.loio ?? undefined,
              product: r.metadata.product,
              versionId: r.metadata.versionId,
              version: r.metadata.version
            }
          }
        : {}),
      debug: { rank, rrfScore, boost }
    };
  });

  console.log(`✅ [${sourceName}] ${results.length} results (boost=${boost.toFixed(2)})`);
  return results;
}

// Determine ABAP flavor from query and explicit parameter
function determineAbapFlavor(query: string, explicitFlavor?: 'standard' | 'cloud' | 'auto'): 'standard' | 'cloud' {
  // If explicit flavor is specified (not 'auto'), use it
  if (explicitFlavor && explicitFlavor !== 'auto') {
    return explicitFlavor;
  }
  
  // Auto-detect from query
  const cloudMatch = query.match(/\b(cloud|btp|steampunk)\b/i);
  const standardMatch = query.match(/\b(standard|on-?premise|onpremise)\b/i);
  
  if (cloudMatch && !standardMatch) {
    return 'cloud';
  }
  
  // Default to standard
  return 'standard';
}

// Sample-heavy sources (code repositories and cheat sheets)
const SAMPLE_SOURCES = [
  'openui5-samples',
  'cap-fiori-showcase',
  'abap-platform-rap-opensap',
  'cloud-abap-rap',
  'abap-platform-reuse-services',
  'abap-cheat-sheets',
  'abap-fiori-showcase'
];

// Language suffixes to filter out for multi-language sources (e.g., CleanABAP_de, CleanABAP_ja)
// These are translation duplicates of English content
const NON_ENGLISH_SUFFIXES = ['_de', '_ja', '_zh', '_fr', '_es', '_pt', '_ko', '_kr', '_ru'];

/**
 * Check if a result is a non-English variant of a multi-language source
 * Returns true if the result should be filtered out (is a translation duplicate)
 * Note: dsag-abap-leitfaden is NOT filtered as it's unique content, not a translation
 */
function isNonEnglishVariant(id: string, sourceId: string): boolean {
  // Only filter style guides that have language suffixes (CleanABAP_de, CleanABAP_ja, etc.)
  // Check if the path contains a language-suffixed directory
  for (const suffix of NON_ENGLISH_SUFFIXES) {
    if (id.includes(`/sap-styleguides/CleanABAP${suffix}/`) || 
        id.includes(`CleanABAP${suffix}`) ||
        sourceId.endsWith(suffix)) {
      return true;
    }
  }
  return false;
}

/**
 * Unified search across ABAP documentation sources
 * 
 * @param query - Search query string
 * @param options - Search options
 * @param options.k - Number of results to return (default: CONFIG.RETURN_K = 50)
 * @param options.includeOnline - Include SAP Help and Community searches (default: true)
 * @param options.includeSamples - Include sample repositories (default: true)
 * @param options.abapFlavor - ABAP flavor filter: 'standard', 'cloud', or 'auto' (default: 'auto')
 * @param options.sources - Specific source IDs to search (default: all ABAP sources)
 */
export async function search(
  query: string,
  options: UnifiedSearchOptions = {}
): Promise<SearchResult[]> {
  const {
    k = CONFIG.RETURN_K,
    includeOnline = true,  // Online search enabled by default for comprehensive results
    includeSamples = true,
    abapFlavor = 'auto',
    product,
    sources,
    version
  } = options;

  // Load metadata for boosts and query expansion
  const metadata = loadMetadata();
  const sampleSources = new Set([
    ...SAMPLE_SOURCES,
    ...(metadata.sources ?? []).filter(source => source.type === 'samples').map(source => source.id),
  ]);
  const sourceBoosts = getSourceBoosts();
  const allContextBoosts = getAllContextBoosts();
  
  // Expand query with synonyms and acronyms
  const queryVariants = expandQueryTerms(query);
  const seen = new Map<string, any>();
  
  // Determine ABAP flavor
  const requestedAbapFlavor = determineAbapFlavor(query, abapFlavor);

  // Online SAP Help product scope. Precedence: an explicit `product` (e.g. a functional product the
  // caller resolved, like SAP_S4HANA_ON-PREMISE) wins; else the abapFlavor-derived product, but ONLY
  // when the flavor is explicit ('auto' stays unscoped so non-ABAP / functional online queries are
  // never mis-scoped to an ABAP product). An unknown product falls back to unscoped inside
  // searchSapHelp, so a wrong value never silently empties the leg. See test/eval/candidate-probes.md.
  const sapHelpProduct = (product && product.trim())
    ? product.trim()
    : (abapFlavor === 'standard' || abapFlavor === 'cloud' ? ABAP_HELP_PRODUCTS[abapFlavor] : undefined);
  
  // Check if query explicitly mentions ABAP (for extra boosting of official docs)
  const isExplicitAbapQuery = query.match(/\babap\b/i) !== null;
  
  // Detect query contexts for context-aware boosting
  const queryContexts = detectQueryContexts(query);
  
  // Detect implementation intent for sample boosting
  const wantsImplementation = hasImplementationIntent(query);
  const wantsCleanCode = hasCleanCodeIntent(query);

  const sourceFilters = sources?.length
    ? new Set(sources.map(normalizeSourceFilter).filter(Boolean))
    : null;
  const ftsFilters = sourceFilters
    ? { libraries: [...sourceFilters].map(sourceId => `/${sourceId}`) }
    : {};

  for (const r of lookupExactDocs(query, ftsFilters, 10)) {
    seen.set(r.id, r);
  }
  
  // Search the original query first. Synonym variants only fill a sparse pool;
  // they must not replace original candidates or depend on response length.
  for (const variant of queryVariants) {
    try {
      const rows = searchFTS(variant, ftsFilters, OFFLINE_CANDIDATE_LIMIT);
      for (const r of rows) {
        if (!seen.has(r.id)) {
          seen.set(r.id, r);
        }
      }
    } catch (error) {
      console.warn(`FTS query failed for variant "${variant}":`, error);
      continue;
    }
    if (seen.size >= OFFLINE_CANDIDATE_LIMIT) break; // enough candidates
  }
  
  let rows = Array.from(seen.values());
  
  // Filter by specific sources if provided
  if (sourceFilters) {
    rows = rows.filter(r => {
      const sourceId = extractSourceId(r.libraryId || r.id);
      return sourceFilters.has(sourceId);
    });
  }
  
  // Filter samples if not requested
  if (!includeSamples) {
    rows = rows.filter(r => {
      const sourceId = extractSourceId(r.libraryId || r.id);
      return !sampleSources.has(sourceId);
    });
  }
  
  // Filter out non-English variants of multi-language sources (e.g., CleanABAP_de)
  // This keeps dsag-abap-leitfaden as it's unique content, not a translation duplicate
  rows = rows.filter(r => {
    const sourceId = extractSourceId(r.libraryId || r.id);
    return !isNonEnglishVariant(r.id || '', sourceId);
  });
  
  // Smart ABAP library filtering based on flavor
  if (requestedAbapFlavor === 'cloud') {
    // For cloud-specific queries, show cloud ABAP docs
    rows = rows.filter(r => {
      const id = r.id || '';
      
      // Keep all non-ABAP-docs sources (style guides, cheat sheets, samples, etc.)
      if (!id.includes('/abap-docs-')) return true;
      
      // For ABAP docs, ONLY keep cloud library
      return id.includes('/abap-docs-cloud/');
    });
    
    console.log(`Filtered to ABAP Cloud: ${rows.length} results`);
  } else {
    // For standard ABAP queries, show standard (on-premise) ABAP docs
    rows = rows.filter(r => {
      const id = r.id || '';
      
      // Keep all non-ABAP-docs sources (style guides, cheat sheets, samples, etc.)
      if (!id.includes('/abap-docs-')) return true;
      
      // For ABAP docs, ONLY keep standard library (default for on-premise)
      return id.includes('/abap-docs-standard/');
    });
    
    console.log(`Filtered to Standard ABAP (on-premise): ${rows.length} results`);
  }
  
  // CRITICAL: Take more candidates BEFORE merging with online results
  // This prevents relevant offline docs from being hidden by the early slice
  
  // Convert offline results to consistent format with source boosts
  // Each result gets a rank-based RRF score plus boost multipliers
  const offlineResults: SearchResult[] = rows.slice(0, OFFLINE_CANDIDATE_LIMIT).map((r, index) => {
    const sourceId = extractSourceId(r.libraryId || r.id);
    let boost = sourceBoosts[sourceId] || 0;
    
    // Extra boost for official ABAP docs when "abap" is explicitly in the query
    // Reduced from 2.0 to 0.5 to prevent generic docs from outranking specific content
    if (isExplicitAbapQuery && r.id.includes('/abap-docs-')) {
      boost += 1.0;
    }
    
    // Additional boost for library-specific queries
    if (requestedAbapFlavor === 'cloud' && r.id.includes('/abap-docs-cloud/')) {
      boost += 1.0;
    } else if (requestedAbapFlavor === 'standard' && r.id.includes('/abap-docs-standard/')) {
      boost += 0.5;
    }
    
    // Apply context boosts from metadata
    for (const ctx of queryContexts) {
      const ctxBoosts = allContextBoosts[ctx];
      if (ctxBoosts) {
        // Check if this source's libraryId matches any boosted library
        const libraryId = r.libraryId || `/${sourceId}`;
        if (ctxBoosts[libraryId] && (!sampleSources.has(sourceId) || wantsImplementation)) {
          boost += ctxBoosts[libraryId];
        }
      }
    }
    
    // Intent-based sample boosting
    if (wantsImplementation && sampleSources.has(sourceId)) {
      boost += 1.5; // Significant boost for samples when user wants implementation
    }
    
    // Title boosting: boost results where query terms appear in the title
    const title = (r.title || '').toLowerCase();
    const queryTerms = query.toLowerCase().split(/\s+/).filter(t => t.length > 2);
    let titleMatchCount = 0;
    for (const term of queryTerms) {
      if (title.includes(term)) {
        titleMatchCount++;
      }
    }
    if (titleMatchCount > 0) {
      // Boost proportional to how many query terms match in title
      boost += 0.5 * titleMatchCount;
    }

    // Explicit UI5, wdi5 and CAP queries should not be dominated by ABAP
    // keyword pages matching generic words such as table, input or selection.
    // Preserve mixed-domain requests that explicitly ask for ABAP.
    const isOtherTechnologyQuery = queryContexts.some(context => ['ui5', 'wdi5', 'cap'].includes(context));
    if (queryContexts.includes('wdi5') && sourceId === 'wdi5') {
      boost += 5.0;
    }
    if (isOtherTechnologyQuery && !isExplicitAbapQuery && sourceId.startsWith('abap-docs-')) {
      boost -= 0.9;
    }
    
    // Glossary down-ranking: slightly penalize glossary entries to prefer practical guides
    // Glossary entries are useful for definitions but often not what users want for "how to" queries
    if (r.id && r.id.includes('_GLOSRY')) {
      boost -= 0.3;
    }
    
    // Clean code intent: boost style guides significantly
    if (wantsCleanCode && sourceId === 'sap-styleguides') {
      boost += 3.0;
    }
    
    // Down-rank news articles for non-news queries
    if (r.id && r.id.includes('ABENNEWS-') && !hasNewsIntent(query)) {
      boost -= 0.8;
    }
    
    // Penalize example documents when user doesn't want examples
    const isExampleDoc = r.id && (r.id.includes('_ABEXA') || r.id.includes('_EXAMPLE'));
    if (isExampleDoc && !wantsImplementation) {
      boost -= 0.3;
    }
    
    // Annotation query handling
    const annotationPatterns = extractAnnotationPatterns(query);
    const isAnnotationQuery = hasAnnotationQuery(query);
    
    if (isAnnotationQuery) {
      const textLower = (r.text || r.description || '').toLowerCase();
      const idLower = (r.id || '').toLowerCase();
      
      // 1. Strong boost for results that contain the exact annotation pattern in text
      for (const pattern of annotationPatterns) {
        if (textLower.includes(pattern.toLowerCase())) {
          boost += 2.0; // Strong boost for exact annotation match in content
        }
      }
      
      // 2. Boost annotation definition docs (_ANNO files)
      if (idLower.includes('_anno')) {
        boost += 1.5;
      }
      
      // 3. Boost CDS annotation reference docs (ABENCDS_F1_)
      if (idLower.includes('abencds_f1_')) {
        boost += 1.0;
      }
      
      // 4. Penalize unrelated example docs for annotation queries
      if (r.id && r.id.includes('_ABEXA') && annotationPatterns.length > 0) {
        // Check if the example actually mentions the annotation
        let mentionsAnnotation = false;
        for (const pattern of annotationPatterns) {
          if (textLower.includes(pattern.toLowerCase())) {
            mentionsAnnotation = true;
            break;
          }
        }
        if (!mentionsAnnotation) {
          boost -= 1.0; // Penalize examples that don't mention the queried annotation
        }
      }
    }
    
    // Calculate RRF score based on BM25 rank (index)
    // rank is 1-based for RRF formula
    const rank = index + 1;
    const rrfScore = rrf(rank) * RRF_WEIGHTS.offline;
    
    // Final score = RRF score * boost multiplier
    // We use (1 + boost) so boost=0 gives multiplier of 1
    const finalScore = rrfScore * (1 + boost);
    
    return {
      id: r.id,
      text: `${r.title || ""}\n\n${r.description || ""}\n\n${r.id}`,
      bm25: r.bm25Score,
      sourceId,
      path: r.id,
      relFile: r.relFile || '',
      finalScore,
      sourceKind: 'offline' as const,
      debug: {
        bm25Score: r.bm25Score,
        rank,
        rrfScore,
        boost
      }
    };
  });
  
  // Optionally search online sources with timeout
  let onlineResults: SearchResult[] = [];
  
  if (includeOnline) {
    console.log(`🌐 [ONLINE] Starting online searches for "${query}" (${ONLINE_TIMEOUT_MS}ms timeout)...`);
    
    const onlineSearches = await Promise.allSettled([
      // SAP Help search with timeout (version filter applies to this source only)
      withTimeout(searchSapHelp(query, version, sapHelpProduct), ONLINE_TIMEOUT_MS, 'SAP Help search'),
      // SAP Community search with timeout  
      withTimeout(searchCommunity(query), ONLINE_TIMEOUT_MS, 'SAP Community search'),
      // Software-Heroes search with timeout - search both EN and DE languages
      // since content is available in both and query could be in either language
      withTimeout(
        (async (): Promise<SearchResponse> => {
          const [enResults, deResults] = await Promise.allSettled([
            searchSoftwareHeroesContent(query, { language: 'en' }),
            searchSoftwareHeroesContent(query, { language: 'de' })
          ]);
          
          // Merge results, deduplicating by URL
          const seenUrls = new Set<string>();
          const mergedResults: ApiSearchResult[] = [];
          
          for (const langResult of [enResults, deResults]) {
            if (langResult.status === 'fulfilled' && langResult.value.results) {
              for (const r of langResult.value.results) {
                if (r.url && !seenUrls.has(r.url)) {
                  seenUrls.add(r.url);
                  mergedResults.push(r);
                }
              }
            }
          }
          
          return {
            results: mergedResults,
            error: mergedResults.length === 0 ? 'No results from either language' : undefined
          };
        })(),
        ONLINE_TIMEOUT_MS,
        'Software-Heroes search'
      )
    ]);
    
    // Online boost makes results competitive with boosted offline results
    // Without this, offline context boosts (~1.9x) completely dominate
    const onlineBoost = 1.5;
    
    // Process each online source using shared helper
    onlineResults.push(
      ...processOnlineSource(onlineSearches[0], 'SAP Help', 'sap_help', RRF_WEIGHTS.sap_help, onlineBoost),
      ...processOnlineSource(onlineSearches[1], 'SAP Community', 'sap_community', RRF_WEIGHTS.sap_community, onlineBoost * 0.5),
      ...processOnlineSource(onlineSearches[2], 'Software-Heroes', 'software_heroes', RRF_WEIGHTS.software_heroes, onlineBoost * 0.9)
    );
    
    console.log(`🌐 [ONLINE] Total: ${onlineResults.length} online results`);
  }
  
  // Merge offline, semantic, and online results
  // Semantic results re-rank BM25 candidates by cosine similarity and slot in via RRF
  const semanticResults = await buildSemanticResults(query, offlineResults, k);
  console.log(`🧠 [SEMANTIC] ${semanticResults.length} semantic results`);

  // The semantic leg only re-ranks these offline candidates. Add its weighted
  // RRF contribution once, applying the existing document boost to both legs.
  // Taking the maximum during deduplication discarded the semantic score.
  const semanticScores = new Map(semanticResults.map(result => [dedupeKey(result), result.finalScore]));
  const fusedOfflineResults = offlineResults.map(result => ({
    ...result,
    finalScore: result.finalScore + (semanticScores.get(dedupeKey(result)) ?? 0) * (1 + (result.debug?.boost ?? 0))
  }));
  const allResults = [...fusedOfflineResults, ...onlineResults];
  
  // Sort by final score (higher = better)
  allResults.sort((a, b) => b.finalScore - a.finalScore);
  
  // Deduplicate using source-aware keys (URL canonicalization for online)
  // This properly handles SAP Help duplicates that differ only by version/locale params
  const deduped = new Map<string, SearchResult>();
  for (const result of allResults) {
    const key = dedupeKey(result);
    if (!deduped.has(key) || deduped.get(key)!.finalScore < result.finalScore) {
      deduped.set(key, result);
    }
  }
  
  // Second pass: deduplicate release notes with identical content (ABENNEWS-*)
  // These often have different IDs but identical snippets across versions
  const contentDeduped = new Map<string, SearchResult>();
  const releaseNoteTexts = new Map<string, string>(); // Track seen release note content
  
  for (const result of deduped.values()) {
    // Check if this is a release note entry
    if (result.id && result.id.includes('ABENNEWS-')) {
      // Use the text content (excluding the ID part) as the dedupe key
      const textWithoutId = result.text.replace(/ABENNEWS-\d+/g, 'ABENNEWS-XXX').trim();
      const contentKey = `release-note:${textWithoutId.substring(0, 200)}`; // First 200 chars
      
      if (releaseNoteTexts.has(contentKey)) {
        // Skip duplicate release note content, keep the one with higher score
        const existingKey = releaseNoteTexts.get(contentKey)!;
        if (contentDeduped.get(existingKey)!.finalScore < result.finalScore) {
          contentDeduped.delete(existingKey);
          contentDeduped.set(result.id, result);
          releaseNoteTexts.set(contentKey, result.id);
        }
        continue;
      }
      releaseNoteTexts.set(contentKey, result.id);
    }
    contentDeduped.set(result.id, result);
  }
  
  console.log(`Deduplication: ${allResults.length} -> ${deduped.size} -> ${contentDeduped.size} unique results (incl. release notes)`);
  
  // Return top k results
  return Array.from(contentDeduped.values())
    .sort((a, b) => b.finalScore - a.finalScore)
    .slice(0, k);
}
