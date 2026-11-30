import { neon } from '@neondatabase/serverless';
import fs from 'fs';

let sqlClient = null;

function getSql() {
  if (sqlClient) return sqlClient;
  const rawUrl = process.env.DATABASE_URL || '';
  const url = rawUrl.replace(/^[\uFEFF\s"']+|[\s"']+$/g, '');
  if (!url) return null;
  sqlClient = neon(url);
  return sqlClient;
}

export function isDatabaseConfigured() {
  return Boolean(process.env.DATABASE_URL);
}

/**
 * Loads both instructor alterations and xerife audit reviews from Neon Postgres
 * (with fallback to local JSON files if DATABASE_URL is absent).
 */
export async function fetchInstructorState(fallbackAltPath, fallbackRevPath) {
  const sql = getSql();
  if (!sql) {
    let alterations = [];
    let reviews = [];
    try {
      if (fallbackAltPath && fs.existsSync(fallbackAltPath)) {
        alterations = JSON.parse(fs.readFileSync(fallbackAltPath, 'utf-8'));
      }
      if (fallbackRevPath && fs.existsSync(fallbackRevPath)) {
        reviews = JSON.parse(fs.readFileSync(fallbackRevPath, 'utf-8'));
      }
    } catch (err) {
      console.error('[CSMAR DB] Fallback JSON read error:', err);
    }
    return { alterations, reviews };
  }

  const [altRows, revRows] = await Promise.all([
    sql`SELECT * FROM csmar_alterations ORDER BY created_at ASC`,
    sql`SELECT * FROM csmar_xerife_reviews ORDER BY updated_at DESC`,
  ]);

  const alterations = altRows.map(r => {
    const posto = r.instructor_posto ? `${r.instructor_posto} ` : '';
    const rgPart = r.instructor_rg && r.instructor_rg !== 'CSMAR' ? ` (RG ${r.instructor_rg})` : '';
    return {
      id: r.id,
      timestamp: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      studentNumber: Number(r.student_number),
      studentName: r.student_name,
      type: r.type,
      date: r.date,
      reason: r.reason,
      rawText: r.raw_text || '',
      instructorGuerra: r.instructor_guerra,
      instructorRg: r.instructor_rg,
      instructorPosto: r.instructor_posto || '',
      instructorObm: r.instructor_obm || '',
      author: `${posto}${r.instructor_guerra}${rgPart}`.trim(),
    };
  });

  const reviews = revRows.map(r => {
    const posto = r.instructor_posto ? `${r.instructor_posto} ` : '';
    const rgPart = r.instructor_rg ? ` (RG ${r.instructor_rg})` : '';
    return {
      entryKey: r.entry_key,
      dayId: Number(r.day_id),
      dayDate: r.day_date,
      category: r.category,
      studentNumbers: Array.isArray(r.student_numbers) ? r.student_numbers : [],
      originalText: r.original_text,
      status: r.status, // 'confirmado' | 'desmentido'
      note: r.note || '',
      instructorGuerra: r.instructor_guerra,
      instructorRg: r.instructor_rg,
      instructorPosto: r.instructor_posto || '',
      instructorLabel: `${posto}${r.instructor_guerra}${rgPart}`.trim(),
      updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
    };
  });

  return { alterations, reviews };
}

export async function insertInstructorAlteration(alt, fallbackAltPath) {
  const sql = getSql();
  if (!sql) {
    let list = [];
    if (fallbackAltPath && fs.existsSync(fallbackAltPath)) {
      list = JSON.parse(fs.readFileSync(fallbackAltPath, 'utf-8'));
    }
    list.push(alt);
    if (fallbackAltPath) {
      fs.writeFileSync(fallbackAltPath, JSON.stringify(list, null, 2), 'utf-8');
    }
    return alt;
  }

  await sql`
    INSERT INTO csmar_alterations (
      id, student_number, student_name, type, date, reason, raw_text,
      instructor_guerra, instructor_rg, instructor_posto, instructor_obm
    ) VALUES (
      ${alt.id},
      ${alt.studentNumber},
      ${alt.studentName},
      ${alt.type},
      ${alt.date},
      ${alt.reason},
      ${alt.rawText || ''},
      ${alt.instructorGuerra},
      ${alt.instructorRg},
      ${alt.instructorPosto || ''},
      ${alt.instructorObm || ''}
    )
  `;
  return alt;
}

export async function insertInstructorAlterationsBatch(altList = [], fallbackAltPath) {
  if (!Array.isArray(altList) || altList.length === 0) return [];
  const sql = getSql();
  if (!sql) {
    let list = [];
    if (fallbackAltPath && fs.existsSync(fallbackAltPath)) {
      list = JSON.parse(fs.readFileSync(fallbackAltPath, 'utf-8'));
    }
    list.push(...altList);
    if (fallbackAltPath) {
      fs.writeFileSync(fallbackAltPath, JSON.stringify(list, null, 2), 'utf-8');
    }
    return altList;
  }

  await Promise.all(
    altList.map(
      (alt) => sql`
        INSERT INTO csmar_alterations (
          id, student_number, student_name, type, date, reason, raw_text,
          instructor_guerra, instructor_rg, instructor_posto, instructor_obm
        ) VALUES (
          ${alt.id},
          ${alt.studentNumber},
          ${alt.studentName},
          ${alt.type},
          ${alt.date},
          ${alt.reason},
          ${alt.rawText || ''},
          ${alt.instructorGuerra},
          ${alt.instructorRg},
          ${alt.instructorPosto || ''},
          ${alt.instructorObm || ''}
        )
      `
    )
  );

  return altList;
}

export async function deleteInstructorAlteration(id, fallbackAltPath) {
  const sql = getSql();
  if (!sql) {
    if (fallbackAltPath && fs.existsSync(fallbackAltPath)) {
      const list = JSON.parse(fs.readFileSync(fallbackAltPath, 'utf-8')).filter(a => a.id !== id);
      fs.writeFileSync(fallbackAltPath, JSON.stringify(list, null, 2), 'utf-8');
    }
    return true;
  }

  const res = await sql`DELETE FROM csmar_alterations WHERE id = ${id} RETURNING id`;
  return res.length > 0;
}

export async function upsertXerifeReview(rev, fallbackRevPath) {
  const sql = getSql();
  if (!sql) {
    let list = [];
    if (fallbackRevPath && fs.existsSync(fallbackRevPath)) {
      list = JSON.parse(fs.readFileSync(fallbackRevPath, 'utf-8')).filter(r => r.entryKey !== rev.entryKey);
    }
    list.unshift({ ...rev, updatedAt: new Date().toISOString() });
    if (fallbackRevPath) {
      fs.writeFileSync(fallbackRevPath, JSON.stringify(list, null, 2), 'utf-8');
    }
    return rev;
  }

  await sql`
    INSERT INTO csmar_xerife_reviews (
      entry_key, day_id, day_date, category, student_numbers,
      original_text, status, note, instructor_guerra, instructor_rg, instructor_posto, updated_at
    ) VALUES (
      ${rev.entryKey},
      ${rev.dayId},
      ${rev.dayDate},
      ${rev.category},
      ${JSON.stringify(rev.studentNumbers || [])}::jsonb,
      ${rev.originalText},
      ${rev.status},
      ${rev.note || ''},
      ${rev.instructorGuerra},
      ${rev.instructorRg},
      ${rev.instructorPosto || ''},
      NOW()
    )
    ON CONFLICT (entry_key) DO UPDATE SET
      status = EXCLUDED.status,
      note = EXCLUDED.note,
      instructor_guerra = EXCLUDED.instructor_guerra,
      instructor_rg = EXCLUDED.instructor_rg,
      instructor_posto = EXCLUDED.instructor_posto,
      updated_at = NOW()
  `;
  return rev;
}

export async function deleteXerifeReview(entryKey, fallbackRevPath) {
  const sql = getSql();
  if (!sql) {
    if (fallbackRevPath && fs.existsSync(fallbackRevPath)) {
      const list = JSON.parse(fs.readFileSync(fallbackRevPath, 'utf-8')).filter(r => r.entryKey !== entryKey);
      fs.writeFileSync(fallbackRevPath, JSON.stringify(list, null, 2), 'utf-8');
    }
    return true;
  }

  const res = await sql`DELETE FROM csmar_xerife_reviews WHERE entry_key = ${entryKey} RETURNING entry_key`;
  return res.length > 0;
}

export async function getSheetCache(key) {
  const sql = getSql();
  if (!sql) return null;
  try {
    const rows = await sql`SELECT csv_content, updated_at FROM csmar_sheets_cache WHERE key = ${key} LIMIT 1`;
    if (rows && rows.length > 0) {
      return {
        content: rows[0].csv_content,
        updatedAt: rows[0].updated_at instanceof Date ? rows[0].updated_at.toISOString() : String(rows[0].updated_at),
      };
    }
  } catch (err) {
    console.error(`[CSMAR DB] Error reading sheet cache for ${key}:`, err.message);
  }
  return null;
}

export async function setSheetCache(key, csvContent) {
  const sql = getSql();
  if (!sql || !csvContent) return false;
  try {
    await sql`
      INSERT INTO csmar_sheets_cache (key, csv_content, updated_at)
      VALUES (${key}, ${csvContent}, NOW())
      ON CONFLICT (key) DO UPDATE SET
        csv_content = EXCLUDED.csv_content,
        updated_at = NOW()
    `;
    return true;
  } catch (err) {
    console.error(`[CSMAR DB] Error writing sheet cache for ${key}:`, err.message);
    return false;
  }
}
