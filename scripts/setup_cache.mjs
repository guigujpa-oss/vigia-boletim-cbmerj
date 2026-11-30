import { neon } from '@neondatabase/serverless';
import fs from 'fs';

const url = 'postgresql://neondb_owner:npg_MrhBugjH2W4w@ep-late-lab-b6gw6ljf-pooler.c-2.sa-east-1.aws.neon.tech/csmar_2026?sslmode=require';
const sql = neon(url);

async function run() {
  await sql`
    CREATE TABLE IF NOT EXISTS csmar_sheets_cache (
      key VARCHAR(64) PRIMARY KEY,
      csv_content TEXT NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `;
  console.log('Table csmar_sheets_cache ready!');

  const sheetContent = fs.readFileSync('data/sheet.csv', 'utf8');
  await sql`
    INSERT INTO csmar_sheets_cache (key, csv_content, updated_at)
    VALUES ('livro_alunos', ${sheetContent}, NOW())
    ON CONFLICT (key) DO UPDATE SET
      csv_content = EXCLUDED.csv_content,
      updated_at = NOW();
  `;
  console.log('Stored livro_alunos in csmar_sheets_cache!');

  if (fs.existsSync('data/tabela_tamanhos.csv')) {
    const studentsContent = fs.readFileSync('data/tabela_tamanhos.csv', 'utf8');
    await sql`
      INSERT INTO csmar_sheets_cache (key, csv_content, updated_at)
      VALUES ('dados_alunos', ${studentsContent}, NOW())
      ON CONFLICT (key) DO UPDATE SET
        csv_content = EXCLUDED.csv_content,
        updated_at = NOW();
    `;
    console.log('Stored dados_alunos in csmar_sheets_cache!');
  }

  const rows = await sql`SELECT key, length(csv_content) as bytes, updated_at FROM csmar_sheets_cache`;
  console.log('Cache status:', rows);
}

run().catch(console.error);
