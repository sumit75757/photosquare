import fs from 'fs';
import path from 'path';
import express from 'express';
import cors from 'cors';
import { config } from './config.js';
import { initDatabase } from './services/db.js';
import { initDriveService } from './services/driveService.js';
import { startScheduler } from './services/schedulerService.js';
import apiRouter from './routes/api.js';

initDatabase();
initDriveService();
startScheduler();

const app = express();
const distDir = path.resolve(config.rootDir, '../dist');

app.use(
  cors({
    origin: [config.clientOrigin, `http://localhost:${config.port}`, `http://127.0.0.1:${config.port}`],
    credentials: true,
  })
);
app.use(express.json({ limit: '15mb' }));

app.use('/api', apiRouter);

const indexHtmlPath = path.join(distDir, 'index.html');
app.use(express.static(distDir));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api')) return next();
  if (!fs.existsSync(indexHtmlPath)) {
    return res.status(503).send('Frontend build in progress. Please refresh in a moment.');
  }
  res.sendFile(indexHtmlPath);
});

app.use((err, _req, res, _next) => {
  console.error('[API Error]', err);
  res.status(err.status || 500).json({
    error: err.message || 'Internal server error',
  });
});

app.listen(config.port, () => {
  console.log(`[Server] PhotoSquare single server running on http://localhost:${config.port}`);
});
