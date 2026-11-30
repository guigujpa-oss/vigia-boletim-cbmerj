import express from 'express';
import cors from 'cors';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { exec } from 'child_process';
import {
  parseCSV,
  processCSMARData,
  parseStudentsCatalog,
  mergeStudentsCatalog,
  formatRG,
} from './server/parser.js';
import { parseNaturalAlteration, parseBatchWithAI } from './server/agentParser.js';
import {
  fetchInstructorState,
  insertInstructorAlteration,
  insertInstructorAlterationsBatch,
  deleteInstructorAlteration,
  upsertXerifeReview,
  deleteXerifeReview,
  getSheetCache,
  setSheetCache,
} from './server/db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const IS_VERCEL = Boolean(process.env.VERCEL);

const app = express();
const PORT = process.env.PORT || 3001;

const SHEET_ID = '1QKbUcoVzsnmXQINu43AmGXr81zz5pxksd6rW8nEYmSU';
const STUDENTS_SHEET_ID = '13P910w8C8TxYkJgyfqe1uL_BjMYxuhNjNyFXe98appc';

const BUNDLED_DATA_DIR = path.join(__dirname, 'data');
const RUNTIME_DATA_DIR = IS_VERCEL ? path.join(os.tmpdir(), 'csmar-data') : BUNDLED_DATA_DIR;

if (IS_VERCEL && !fs.existsSync(RUNTIME_DATA_DIR)) {
  fs.mkdirSync(RUNTIME_DATA_DIR, { recursive: true });
}

const BUNDLED_CSV_PATH = path.join(BUNDLED_DATA_DIR, 'sheet.csv');
const BUNDLED_STUDENTS_CSV_PATH = path.join(BUNDLED_DATA_DIR, 'dados_alunos.csv');
const MASTER_ROSTER_PATH = path.join(BUNDLED_DATA_DIR, 'efetivo_completo_114.json');
const INSTRUCTORS_LOOKUP_PATH = path.join(BUNDLED_DATA_DIR, 'instrutores_lookup.json');

const RUNTIME_CSV_PATH = path.join(RUNTIME_DATA_DIR, 'sheet.csv');
const RUNTIME_STUDENTS_CSV_PATH = path.join(RUNTIME_DATA_DIR, 'dados_alunos.csv');
const FALLBACK_ALTERATIONS_PATH = path.join(RUNTIME_DATA_DIR, 'manual_alterations.json');
const FALLBACK_REVIEWS_PATH = path.join(RUNTIME_DATA_DIR, 'xerife_reviews.json');

const AGY_BIN_WIN = 'C:\\Users\\GMartins\\.gemini\\bin\\agy.exe';
const GDRIVE_CMD = fs.existsSync(AGY_BIN_WIN)
  ? `"${AGY_BIN_WIN}" plugin-cli gdrive`
  : 'gdrive';

function resolveReadablePath(runtimePath, bundledPath) {
  if (fs.existsSync(runtimePath)) return runtimePath;
  return bundledPath;
}

// Cache static JSON lookups once per instance
let cachedMasterRoster = null;
const photoMap = new Map();
let cachedInstructorsLookup = null;

function getMasterRoster() {
  if (cachedMasterRoster) return cachedMasterRoster;
  if (fs.existsSync(MASTER_ROSTER_PATH)) {
    try {
      const rawList = JSON.parse(fs.readFileSync(MASTER_ROSTER_PATH, 'utf-8'));
      cachedMasterRoster = rawList.map(item => {
        if (item.fotoBase64) {
          photoMap.set(item.number, item.fotoBase64);
        }
        return item;
      });
      return cachedMasterRoster;
    } catch (err) {
      console.error('[CSMAR] Erro ao ler efetivo_completo_114.json:', err);
    }
  }
  return [];
}

function getInstructorsLookup() {
  if (cachedInstructorsLookup) return cachedInstructorsLookup;
  if (fs.existsSync(INSTRUCTORS_LOOKUP_PATH)) {
    try {
      cachedInstructorsLookup = JSON.parse(fs.readFileSync(INSTRUCTORS_LOOKUP_PATH, 'utf-8'));
      return cachedInstructorsLookup;
    } catch (err) {
      console.error('[CSMAR] Erro ao ler instrutores_lookup.json:', err);
    }
  }
  return {};
}

function loadFullStudentsCatalog() {
  const masterRoster = getMasterRoster();

  let csvCatalog = [];
  const studentsCsvPath = resolveReadablePath(RUNTIME_STUDENTS_CSV_PATH, BUNDLED_STUDENTS_CSV_PATH);
  if (fs.existsSync(studentsCsvPath)) {
    try {
      const catalogContent = fs.readFileSync(studentsCsvPath, 'utf-8');
      csvCatalog = parseStudentsCatalog(catalogContent);
    } catch (err) {
      console.error('[CSMAR] Erro ao ler dados_alunos.csv:', err);
    }
  }

  return mergeStudentsCatalog(masterRoster, csvCatalog);
}

app.use(cors());
app.use(express.json());

const distPath = path.join(__dirname, 'dist');
if (!IS_VERCEL && fs.existsSync(distPath)) {
  app.use(express.static(distPath));
}

let lastSyncTimestamp = null;
let isSyncing = false;

/**
 * Builds fresh domain state combining CSVs + Master 114 Roster + Neon Postgres Instructor State
 */
async function buildCurrentData() {
  // Ensure students catalog cache is populated in runtime if available in DB
  if (!fs.existsSync(RUNTIME_STUDENTS_CSV_PATH)) {
    try {
      const cachedStudents = await getSheetCache('dados_alunos');
      if (cachedStudents && cachedStudents.content) {
        fs.writeFileSync(RUNTIME_STUDENTS_CSV_PATH, cachedStudents.content, 'utf-8');
      }
    } catch (_) {}
  }

  const studentsCatalog = loadFullStudentsCatalog();
  const { alterations, reviews } = await fetchInstructorState(
    FALLBACK_ALTERATIONS_PATH,
    FALLBACK_REVIEWS_PATH
  );

  let content = '';
  // 1. Try runtime path first
  if (fs.existsSync(RUNTIME_CSV_PATH)) {
    try {
      content = fs.readFileSync(RUNTIME_CSV_PATH, 'utf-8');
    } catch (_) {}
  }

  // 2. Try Neon DB persistent sheet cache (essential across Vercel serverless cold starts)
  if (!content) {
    try {
      const cached = await getSheetCache('livro_alunos');
      if (cached && cached.content) {
        content = cached.content;
        lastSyncTimestamp = cached.updatedAt;
        try {
          fs.writeFileSync(RUNTIME_CSV_PATH, content, 'utf-8');
        } catch (_) {}
      }
    } catch (e) {
      console.warn('[CSMAR] Falha ao ler cache de planilha no DB:', e.message);
    }
  }

  // 3. Fallback to bundled CSV
  if (!content) {
    const sheetPath = resolveReadablePath(RUNTIME_CSV_PATH, BUNDLED_CSV_PATH);
    if (fs.existsSync(sheetPath)) {
      content = fs.readFileSync(sheetPath, 'utf-8');
      if (!lastSyncTimestamp) {
        lastSyncTimestamp = fs.statSync(sheetPath).mtime.toISOString();
      }
    }
  }

  const records = content ? parseCSV(content) : [];
  return processCSMARData(records, studentsCatalog, alterations, reviews);
}

async function fetchPublicGoogleSheetCSV(sheetId) {
  const url = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv`;
  const resp = await fetch(url, { redirect: 'follow' });
  if (!resp.ok) return null;
  const text = await resp.text();
  if (!text || /^\s*<!doctype html/i.test(text) || /^\s*<html/i.test(text)) {
    return null;
  }
  return text;
}

async function syncGoogleSheets() {
  if (isSyncing) {
    return { status: 'already_syncing', message: 'Sincronização já em andamento.' };
  }
  isSyncing = true;

  try {
    if (IS_VERCEL) {
      const [sheetCsv, studentsCsv] = await Promise.all([
        fetchPublicGoogleSheetCSV(SHEET_ID).catch(() => null),
        fetchPublicGoogleSheetCSV(STUDENTS_SHEET_ID).catch(() => null),
      ]);

      if (!sheetCsv) {
        throw new Error('Não foi possível obter os dados da planilha Google Sheets. Verifique o compartilhamento ou conexão.');
      }

      fs.writeFileSync(RUNTIME_CSV_PATH, sheetCsv, 'utf-8');
      await setSheetCache('livro_alunos', sheetCsv);

      if (studentsCsv) {
        fs.writeFileSync(RUNTIME_STUDENTS_CSV_PATH, studentsCsv, 'utf-8');
        await setSheetCache('dados_alunos', studentsCsv);
      }

      lastSyncTimestamp = new Date().toISOString();
      const data = await buildCurrentData();
      return {
        status: 'success',
        syncedAt: lastSyncTimestamp,
        days: data?.days?.length,
        students: data?.students?.length,
        data,
      };
    }

    return await new Promise((resolve, reject) => {
      const cmd1 = `${GDRIVE_CMD} readonly export ${SHEET_ID} "${RUNTIME_CSV_PATH}" --format csv`;
      const cmd2 = `${GDRIVE_CMD} readonly export ${STUDENTS_SHEET_ID} "${RUNTIME_STUDENTS_CSV_PATH}" --format csv`;

      exec(cmd1, (error, stdout, stderr) => {
        if (error) {
          return reject({ error: stderr || error.message });
        }
        exec(cmd2, async () => {
          try {
            if (fs.existsSync(RUNTIME_CSV_PATH)) {
              await setSheetCache('livro_alunos', fs.readFileSync(RUNTIME_CSV_PATH, 'utf-8'));
            }
            if (fs.existsSync(RUNTIME_STUDENTS_CSV_PATH)) {
              await setSheetCache('dados_alunos', fs.readFileSync(RUNTIME_STUDENTS_CSV_PATH, 'utf-8'));
            }
          } catch (_) {}
          lastSyncTimestamp = new Date().toISOString();
          const data = await buildCurrentData();
          resolve({
            status: 'success',
            syncedAt: lastSyncTimestamp,
            days: data?.days?.length,
            students: data?.students?.length,
            data,
          });
        });
      });
    });
  } finally {
    isSyncing = false;
  }
}

// Lookup Instructor by CBMERJ RG
app.get('/api/instructor/lookup/:rg', (req, res) => {
  const digits = String(req.params.rg || '').replace(/\D/g, '').replace(/^0+/, '');
  if (!digits) {
    return res.json({ success: true, found: false });
  }
  const lookup = getInstructorsLookup();
  const entry = lookup[digits];
  if (!entry) {
    return res.json({ success: true, found: false, rg: formatRG(digits) });
  }
  const [postoGrad, nomeGuerra, nomeCompleto, obm] = entry;
  return res.json({
    success: true,
    found: true,
    rg: formatRG(digits),
    postoGrad,
    nomeGuerra,
    nomeCompleto,
    obm,
  });
});

// Main data endpoint
app.get('/api/data', async (req, res) => {
  try {
    const data = await buildCurrentData();
    res.json({
      success: true,
      data,
      lastSync: lastSyncTimestamp,
      isSyncing,
    });
  } catch (err) {
    console.error('[CSMAR] Erro em GET /api/data:', err);
    res.status(500).json({ success: false, message: 'Erro ao carregar dados.' });
  }
});

app.post('/api/sync', async (req, res) => {
  try {
    const result = await syncGoogleSheets();
    const { data, ...meta } = result;
    const finalData = data || (await buildCurrentData());
    res.json({
      success: true,
      result: meta,
      data: finalData,
      lastSync: lastSyncTimestamp,
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.error || 'Erro ao sincronizar com Google Sheets.',
    });
  }
});

// Serve official student photo binary on demand
app.get('/api/student/:number/photo', (req, res) => {
  getMasterRoster();
  const num = parseInt(req.params.number, 10);
  const b64 = photoMap.get(num);
  if (!b64) {
    return res.status(404).end();
  }
  const cleanB64 = b64.replace(/^data:image\/\w+;base64,/, '');
  const buf = Buffer.from(cleanB64, 'base64');
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
  return res.send(buf);
});

// Single student dossier endpoint
app.get('/api/student/:number', async (req, res) => {
  try {
    const data = await buildCurrentData();
    const num = parseInt(req.params.number, 10);
    const student = data?.students?.find(s => s.number === num);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Aluno não encontrado' });
    }
    res.json({ success: true, student });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Erro ao carregar dossiê.' });
  }
});

// AI / Agent natural language parser endpoint (single item)
app.post('/api/agent/parse', (req, res) => {
  const { text } = req.body;
  if (!text) {
    return res.status(400).json({ success: false, message: 'Texto não informado' });
  }
  const studentsCatalog = loadFullStudentsCatalog();
  const parsed = parseNaturalAlteration(text, studentsCatalog);
  res.json({ success: true, parsed });
});

// AI / Batch multi-alteration natural language parser endpoint
app.post('/api/agent/parse-batch', async (req, res) => {
  try {
    const { text } = req.body;
    if (!text || !String(text).trim()) {
      return res.status(400).json({ success: false, message: 'Texto não informado.' });
    }
    const studentsCatalog = loadFullStudentsCatalog();
    const instructorsLookup = getInstructorsLookup();
    const result = await parseBatchWithAI(String(text), studentsCatalog, instructorsLookup);
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('[CSMAR] Erro em POST /api/agent/parse-batch:', err);
    res.status(500).json({ success: false, message: 'Erro ao analisar texto em lote.' });
  }
});

// Instructor Alterations endpoints
app.get('/api/alterations', async (req, res) => {
  try {
    const { alterations } = await fetchInstructorState(FALLBACK_ALTERATIONS_PATH, FALLBACK_REVIEWS_PATH);
    res.json({ success: true, alterations });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Erro ao listar alterações.' });
  }
});

app.post('/api/alterations', async (req, res) => {
  try {
    const {
      studentNumber,
      studentName,
      type,
      date,
      reason,
      rawText,
      instructorGuerra,
      instructorRg,
      instructorPosto,
      instructorObm,
    } = req.body;

    if (!studentNumber || !type || !reason) {
      return res.status(400).json({ success: false, message: 'Preencha o aluno, tipo e motivo da alteração.' });
    }

    const cleanGuerra = String(instructorGuerra || '').trim().toUpperCase();
    const cleanRg = formatRG(instructorRg || '');

    if (!cleanGuerra || !cleanRg) {
      return res.status(400).json({
        success: false,
        message: 'Informe o Nome de Guerra e o RG do instrutor responsável.',
      });
    }

    const num = parseInt(studentNumber, 10);
    const catalog = loadFullStudentsCatalog();
    const matchedStudent = catalog.find(s => s.number === num);

    const postoClean = String(instructorPosto || '').trim();
    const newAlt = {
      id: `alt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      studentNumber: num,
      studentName: matchedStudent?.nomeCompleto || studentName || `Aluno ${num}`,
      type,
      date: date || new Date().toLocaleDateString('pt-BR'),
      reason: reason.trim(),
      rawText: rawText || '',
      instructorGuerra: cleanGuerra,
      instructorRg: cleanRg,
      instructorPosto: postoClean,
      instructorObm: String(instructorObm || '').trim(),
      author: `${postoClean ? postoClean + ' ' : ''}${cleanGuerra} (RG ${cleanRg})`,
    };

    await insertInstructorAlteration(newAlt, FALLBACK_ALTERATIONS_PATH);
    const data = await buildCurrentData();

    res.json({ success: true, alteration: newAlt, data });
  } catch (err) {
    console.error('[CSMAR] Erro em POST /api/alterations:', err);
    res.status(500).json({ success: false, message: 'Erro ao gravar lançamento do instrutor.' });
  }
});

// Batch creation of multiple alterations at once (AI Batch Launch)
app.post('/api/alterations/batch', async (req, res) => {
  try {
    const {
      items,
      instructorGuerra,
      instructorRg,
      instructorPosto,
      instructorObm,
    } = req.body;

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'Nenhum lançamento informado no lote.' });
    }

    const cleanGuerra = String(instructorGuerra || '').trim().toUpperCase();
    const cleanRg = formatRG(instructorRg || '');
    if (!cleanGuerra || !cleanRg) {
      return res.status(400).json({
        success: false,
        message: 'Informe o Nome de Guerra e o RG do instrutor responsável.',
      });
    }

    const postoClean = String(instructorPosto || '').trim();
    const obmClean = String(instructorObm || '').trim();
    const authorStr = `${postoClean ? postoClean + ' ' : ''}${cleanGuerra} (RG ${cleanRg})`;

    const catalog = loadFullStudentsCatalog();
    const catalogMap = new Map(catalog.map(s => [s.number, s]));
    const nowIso = new Date().toISOString();
    const todayBr = new Date().toLocaleDateString('pt-BR');

    const prepared = items
      .filter(it => it && it.studentNumber && it.type && String(it.reason || '').trim())
      .map((it, idx) => {
        const num = parseInt(it.studentNumber, 10);
        const matched = catalogMap.get(num);
        return {
          id: `alt-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
          timestamp: nowIso,
          studentNumber: num,
          studentName: matched?.nomeCompleto || it.studentName || `Aluno ${num}`,
          type: it.type,
          date: String(it.date || todayBr).trim(),
          reason: String(it.reason).trim(),
          rawText: String(it.rawText || ''),
          instructorGuerra: cleanGuerra,
          instructorRg: cleanRg,
          instructorPosto: postoClean,
          instructorObm: obmClean,
          author: authorStr,
        };
      });

    if (prepared.length === 0) {
      return res.status(400).json({ success: false, message: 'Preencha aluno e motivo em pelo menos um item.' });
    }

    await insertInstructorAlterationsBatch(prepared, FALLBACK_ALTERATIONS_PATH);
    const data = await buildCurrentData();

    res.json({
      success: true,
      count: prepared.length,
      alterations: prepared,
      data,
    });
  } catch (err) {
    console.error('[CSMAR] Erro em POST /api/alterations/batch:', err);
    res.status(500).json({ success: false, message: 'Erro ao gravar lote de alterações.' });
  }
});

app.delete('/api/alterations/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const deleted = await deleteInstructorAlteration(id, FALLBACK_ALTERATIONS_PATH);
    if (!deleted) {
      return res.status(404).json({ success: false, message: 'Alteração não encontrada.' });
    }
    const data = await buildCurrentData();
    res.json({ success: true, data });
  } catch (err) {
    console.error('[CSMAR] Erro em DELETE /api/alterations:', err);
    res.status(500).json({ success: false, message: 'Erro ao remover alteração.' });
  }
});

// Xerife Audit Reviews endpoints (Confirmar / Desmentir informações lançadas pelos xerifes)
app.post('/api/reviews', async (req, res) => {
  try {
    const {
      entryKey,
      dayId,
      dayDate,
      category,
      studentNumbers,
      originalText,
      status, // 'confirmado' | 'desmentido'
      note,
      instructorGuerra,
      instructorRg,
      instructorPosto,
    } = req.body;

    if (!entryKey || !['confirmado', 'desmentido'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Item ou status de auditoria inválido.' });
    }

    const cleanGuerra = String(instructorGuerra || '').trim().toUpperCase();
    const cleanRg = formatRG(instructorRg || '');

    if (!cleanGuerra || !cleanRg) {
      return res.status(400).json({
        success: false,
        message: 'Identifique-se com Nome de Guerra e RG para confirmar ou desmentir registros.',
      });
    }

    const revObj = {
      entryKey,
      dayId: Number(dayId) || 1,
      dayDate: String(dayDate || ''),
      category: String(category || 'alteracao'),
      studentNumbers: Array.isArray(studentNumbers) ? studentNumbers.map(Number) : [],
      originalText: String(originalText || ''),
      status,
      note: String(note || '').trim(),
      instructorGuerra: cleanGuerra,
      instructorRg: cleanRg,
      instructorPosto: String(instructorPosto || '').trim(),
    };

    await upsertXerifeReview(revObj, FALLBACK_REVIEWS_PATH);
    const data = await buildCurrentData();
    res.json({ success: true, review: revObj, data });
  } catch (err) {
    console.error('[CSMAR] Erro em POST /api/reviews:', err);
    res.status(500).json({ success: false, message: 'Erro ao salvar validação do instrutor.' });
  }
});

app.delete('/api/reviews/:entryKey', async (req, res) => {
  try {
    const entryKey = decodeURIComponent(req.params.entryKey);
    await deleteXerifeReview(entryKey, FALLBACK_REVIEWS_PATH);
    const data = await buildCurrentData();
    res.json({ success: true, data });
  } catch (err) {
    console.error('[CSMAR] Erro em DELETE /api/reviews:', err);
    res.status(500).json({ success: false, message: 'Erro ao reverter auditoria.' });
  }
});

if (!IS_VERCEL) {
  if (fs.existsSync(distPath)) {
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  setInterval(() => {
    syncGoogleSheets().catch(err => console.error('[CSMAR] Falha no sync periódico:', err));
  }, 5 * 60 * 1000);

  app.listen(PORT, () => {
    console.log(`🚀 [CSMAR Server] Rodando na porta http://localhost:${PORT}`);
  });
}

export default app;
