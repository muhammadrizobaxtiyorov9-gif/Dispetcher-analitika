import express from "express";
import cors from "cors";
import bodyParser from "body-parser";
import fs from "fs";
import path from "path";
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const app = express();
  const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

  app.use(cors());
  app.use(bodyParser.json({ limit: '50mb' }));
  app.use(bodyParser.urlencoded({ limit: '50mb', extended: true }));

  // Ma'lumotlarni saqlash uchun papkalar
  const DATA_DIR = path.join(__dirname, '../data');
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR);

  const REPORTS_DIR = path.join(DATA_DIR, 'reports');
  if (!fs.existsSync(REPORTS_DIR)) fs.mkdirSync(REPORTS_DIR);

  const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

  // --- REPORTS API (Hisobotlar) ---

  // 1. Hisobotni saqlash (POST)
  app.post('/api/reports', (req, res) => {
      try {
          const { date, ...data } = req.body;
          if (!date) return res.status(400).send('Sana (date) talab qilinadi');
          
          const filePath = path.join(REPORTS_DIR, `${date}.json`);
          fs.writeFileSync(filePath, JSON.stringify({ date, ...data }, null, 2));
          
          console.log(`[Saved] Report for ${date}`);
          res.json({ success: true, message: "Saqlandi" });
      } catch (e: any) {
          console.error("Save error:", e);
          res.status(500).json({ error: e.message });
      }
  });

  // 2. Bitta hisobotni olish (GET by Date)
  app.get('/api/reports/:date', (req, res) => {
      const filePath = path.join(REPORTS_DIR, `${req.params.date}.json`);
      if (fs.existsSync(filePath)) {
          const data = fs.readFileSync(filePath, 'utf8');
          res.json(JSON.parse(data));
      } else {
          res.status(404).send('Report not found');
      }
  });

  // 3. Barcha hisobotlar ro'yxatini olish (GET List)
  app.get('/api/reports', (req, res) => {
      try {
          const files = fs.readdirSync(REPORTS_DIR);
          const reports = files
              .filter(file => file.endsWith('.json'))
              .map(file => {
                  const content = JSON.parse(fs.readFileSync(path.join(REPORTS_DIR, file), 'utf8'));
                  return {
                      date: content.date,
                      timestamp: content.timestamp,
                      wagonCount: content.wagons ? content.wagons.length : 0
                  };
              });
          res.json(reports);
      } catch (e) {
          res.json([]);
      }
  });

  // 4. Hisobotni o'chirish (DELETE)
  app.delete('/api/reports/:date', (req, res) => {
      const filePath = path.join(REPORTS_DIR, `${req.params.date}.json`);
      if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
          console.log(`[Deleted] Report ${req.params.date}`);
          res.json({ success: true });
      } else {
          res.status(404).send('Not found');
      }
  });

  // --- SETTINGS API (Sozlamalar) ---

  app.post('/api/settings', (req, res) => {
      fs.writeFileSync(SETTINGS_FILE, JSON.stringify(req.body, null, 2));
      res.json({ success: true });
  });

  app.get('/api/settings', (req, res) => {
      if (fs.existsSync(SETTINGS_FILE)) {
          res.json(JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')));
      } else {
          res.json(null); // Sozlamalar yo'q bo'lsa null qaytadi
      }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    // Serve static files in production
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
