const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const Tesseract = require('tesseract.js');
const dayjs = require('dayjs');
const dbModule = require('./db');

const app = express();
const PORT = process.env.PORT || 7777;
const { db, familyCode, getAccount, getAsset, createAsset, ensureAsset } = dbModule;

app.use(cors());
app.use(express.json());
app.use('/public', express.static(path.join(__dirname, '..', 'public')));

const uploadDir = path.join(__dirname, '..', 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
const upload = multer({ dest: uploadDir });

// Middleware
function auth(req, res, next) {
  const userId = req.header('x-user-id') || 'owner-1';
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  req.user = user;
  next();
}

function ownerOnly(req, res, next) {
  if (req.user.role !== 'owner') {
    return res.status(403).json({ error: 'Read-only' });
  }
  next();
}

function familyAuth(req, res, next) {
  const code = req.header('x-family-code') || req.query.familyCode;
  const access = db.prepare('SELECT * FROM family_access WHERE access_code = ?').get(code);
  if (!access) return res.status(401).json({ error: 'Invalid family code' });
  db.prepare('UPDATE family_access SET last_access_at = datetime("now") WHERE id = ?').run(access.id);
  req.familyAccess = access;
  next();
}

// Routes
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', familyCode, uptime: process.uptime() });
});

app.get('/api/family/code', (req, res) => {
  res.json({ familyCode });
});

// ====== OCR Parsing ======

function parseXueqiuFunds(text) {
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const holdings = [];
  const ignorePatterns = /收益|全部|子账户|交易|资产|私募|模拟|现金宝|总金额|日收益|累计收益|买基金|定投计划|交易记录|资产分析|基金资产|持有收益|选择基金/;
  
  let totalAsset = null;
  let holdingProfit = null;
  
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (ignorePatterns.test(line)) continue;
    
    // Total asset line
    const totalMatch = line.match(/基\s*金\s*资\s*产[^\d]*([\d,]+\.\d{2})/);
    if (totalMatch) {
      totalAsset = Number(totalMatch[1].replace(/,/g, ''));
      continue;
    }
    
    // Holding profit
    const profitMatch = line.match(/持\s*有\s*收\s*益[^\-+\d]*([+-]?[\d,]+\.\d{2})/);
    if (profitMatch) {
      holdingProfit = Number(profitMatch[1].replace(/,/g, ''));
      continue;
    }
    
    // Check if line contains Chinese name
    if (!/[\u4e00-\u9fa5]{2,}/.test(line)) continue;
    
    // Name line (must have Chinese characters)
    const cleanName = line.replace(/[+|-][\d,]+\.\d{2}.*/g, '').replace(/\s+/g, '').trim();
    if (cleanName.length < 2 || cleanName.length > 20) continue;
    
    // Find market value in next lines
    let marketValue = null;
    for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
      const mvMatch = lines[j].match(/([+-]?[\d,]+\.\d{2})/);
      if (mvMatch) {
        const val = Number(mvMatch[1].replace(/,/g, ''));
        if (val > 0 && val < 10000000) { // reasonable market value
          marketValue = val;
          break;
        }
      }
    }
    
    if (marketValue) {
      holdings.push({ name: cleanName, marketValue });
    }
  }
  
  return { holdings, totalAsset, holdingProfit };
}

function parseCiticsRepo(text) {
  // Parse repo screenshots
  const results = [];
  
  // Match patterns like "1天期" "1.790%"
  const termPatterns = [
    /(?:期限|天期|天)[：:\s]*(\d+)\s*天/,
    /(\d+)\s*天期/,
    /GC\d+.*?(\d+).*?([\d.]+)%/,
  ];
  
  // Look for rate percentages
  const rateMatches = text.match(/([\d.]+)\s*%/g);
  if (!rateMatches) return [];
  
  // Find term info
  let term = '1';
  for (const p of termPatterns) {
    const m = text.match(p);
    if (m) { term = m[1]; break; }
  }
  
  // Find amount
  const amountMatch = text.match(/(?:金额|投入)[：:\s]*([\d,]+\.?\d*)/);
  const amount = amountMatch ? Number(amountMatch[1].replace(/,/g, '')) : 0;
  
  // Find dates
  const dateMatch = text.match(/(20\d{2}[-年]\d{1,2}[-月]\d{1,2})/);
  
  if (rateMatches.length > 0) {
    const rate = parseFloat(rateMatches[0]);
    const endDate = dateMatch ? dateMatch[1].replace(/年/g, '-').replace(/月/g, '-').replace(/日/g, '') : dayjs().add(parseInt(term), 'day').format('YYYY-MM-DD');
    results.push({
      type: 'repo',
      term: term + '天',
      rate: rate,
      amount: amount,
      startDate: dayjs().format('YYYY-MM-DD'),
      endDate: endDate
    });
  }
  
  return results;
}

function parseCiticsMoneyFund(text) {
  const results = [];
  
  // Match money fund name
  const namePatterns = [
    /([\u4e00-\u9fa5]+(?:天天发|货币|现金))/,
    /基金名称[：:\s]*([\u4e00-\u9fa5]+)/
  ];
  
  let name = null;
  for (const p of namePatterns) {
    const m = text.match(p);
    if (m) { name = m[1]; break; }
  }
  
  if (!name && /天天发|货币/.test(text)) {
    name = '华泰天天发货币';
  }
  
  if (name) {
    // Find amount
    const amountMatch = text.match(/(?:金额|份额|持有)[：:\s]*([\d,]+\.?\d*)/);
    const amount = amountMatch ? Number(amountMatch[1].replace(/,/g, '')) : 0;
    
    // Find 7-day annual rate
    const rateMatch = text.match(/(?:7日年化|年化)[：:\s]*([\d.]+)%/);
    const rate = rateMatch ? parseFloat(rateMatch[1]) : 0;
    
    // Find yesterday profit
    const profitMatch = text.match(/(?:昨日收益|昨日)[：:\s]*([\d,]+\.?\d*)/);
    const profit = profitMatch ? Number(profitMatch[1].replace(/,/g, '')) : 0;
    
    results.push({
      type: 'money_fund',
      name: name,
      amount: amount,
      annualRate: rate,
      yesterdayProfit: profit
    });
  }
  
  return results;
}

app.post('/api/ocr/parse', auth, ownerOnly, upload.single('image'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'image file required' });
    
    const sourceApp = req.body.sourceApp || 'xueqiu';
    const ocr = await Tesseract.recognize(req.file.path, 'chi_sim+eng', {
      logger: m => console.log(`OCR: ${m.progress}`)
    });
    
    const rawText = ocr.data.text || '';
    let parsed = { sourceApp, items: [], confidence: 0 };
    
    if (sourceApp === 'xueqiu' || /基金|持仓/.test(rawText)) {
      const result = parseXueqiuFunds(rawText);
      parsed.items = result.holdings;
      parsed.totalAsset = result.totalAsset;
      parsed.holdingProfit = result.holdingProfit;
      parsed.confidence = result.holdings.length > 0 ? 0.8 : 0.5;
    } else if (sourceApp === 'citics' || /逆回购|国债/.test(rawText)) {
      const repos = parseCiticsRepo(rawText);
      const funds = parseCiticsMoneyFund(rawText);
      parsed.items = [...repos, ...funds];
      parsed.confidence = (repos.length + funds.length) > 0 ? 0.7 : 0.3;
    }
    
    // Save OCR job
    const jobId = uuidv4();
    db.prepare(`INSERT INTO ocr_jobs (id, source_app, raw_text, parsed_json, confidence, status, created_by)
                VALUES (?, ?, ?, ?, ?, 'parsed', ?)`)
      .run(jobId, sourceApp, rawText, JSON.stringify(parsed), parsed.confidence, req.user.id);
    
    fs.unlink(req.file.path, () => {});
    
    res.json({ jobId, confidence: parsed.confidence, parsed, rawText: rawText.substring(0, 500) });
  } catch (e) {
    console.error('OCR error:', e);
    res.status(500).json({ error: 'OCR failed: ' + e.message });
  }
});

// ====== Position Management ======

app.post('/api/positions/fund', auth, ownerOnly, (req, res) => {
  const { platform, name, code, marketValue, holdingProfit } = req.body;
  if (!platform || !name) return res.status(400).json({ error: 'platform and name required' });
  
  try {
    const account = getAccount(platform);
    if (!account) return res.status(400).json({ error: 'Account not found' });
    
    const asset = ensureAsset(code || null, name, 'fund');
    
    // Update or insert position
    const existing = db.prepare('SELECT * FROM positions WHERE account_id = ? AND asset_id = ?').get(account.id, asset.id);
    
    if (existing) {
      // Update existing position
      db.prepare(`UPDATE positions SET quantity = ?, cost_value = ?, last_updated = datetime('now') WHERE id = ?`)
        .run(marketValue || 0, marketValue || 0, existing.id);
    } else {
      // Create new position
      db.prepare(`INSERT INTO positions (id, account_id, asset_id, quantity, cost_value) VALUES (?, ?, ?, ?, ?)`)
        .run(uuidv4(), account.id, asset.id, marketValue || 0, marketValue || 0);
    }
    
    res.json({ ok: true, assetId: asset.id });
  } catch (e) {
    console.error('Position save error:', e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/positions/repo', auth, ownerOnly, (req, res) => {
  const { term, rate, amount, endDate } = req.body;
  if (!term || !rate || !amount) return res.status(400).json({ error: 'term, rate, amount required' });
  
  try {
    const account = getAccount('中信证券');
    const expectedProfit = Number((amount * rate / 365 * parseInt(term)).toFixed(2));
    
    db.prepare(`INSERT INTO repo_positions (id, account_id, term, rate, amount, start_date, end_date, expected_profit, status)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active')`)
      .run(uuidv4(), account.id, term, rate, amount, dayjs().format('YYYY-MM-DD'), endDate, expectedProfit);
    
    res.json({ ok: true, expectedProfit });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/positions/money-fund', auth, ownerOnly, (req, res) => {
  const { name, amount, annualRate, yesterdayProfit } = req.body;
  if (!name || !amount) return res.status(400).json({ error: 'name and amount required' });
  
  try {
    const account = getAccount('中信证券');
    const asset = ensureAsset(null, name, 'money_fund');
    
    const existing = db.prepare('SELECT * FROM money_fund_positions WHERE account_id = ? AND asset_id = ?').get(account.id, asset.id);
    
    if (existing) {
      db.prepare(`UPDATE money_fund_positions SET amount = ?, annual_rate = ?, yesterday_profit = ?, last_updated = datetime('now') WHERE id = ?`)
        .run(amount, annualRate || 0, yesterdayProfit || 0, existing.id);
    } else {
      db.prepare(`INSERT INTO money_fund_positions (id, account_id, asset_id, amount, annual_rate, yesterday_profit)
                  VALUES (?, ?, ?, ?, ?, ?)`)
        .run(uuidv4(), account.id, asset.id, amount, annualRate || 0, yesterdayProfit || 0);
    }
    
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ====== Dashboard ======

app.get('/api/dashboard/summary', (req, res) => {
  // Get family access code
  const access = db.prepare('SELECT * FROM family_access LIMIT 1').get();
  
  // Aggregate all positions
  const fundPositions = db.prepare(`
    SELECT p.*, a.name, a.code, a.type, ac.platform
    FROM positions p
    JOIN assets a ON a.id = p.asset_id
    JOIN accounts ac ON ac.id = p.account_id
    WHERE a.type = 'fund'
  `).all();
  
  const repoPositions = db.prepare(`
    SELECT r.*, ac.platform
    FROM repo_positions r
    JOIN accounts ac ON ac.id = r.account_id
    WHERE r.status = 'active'
  `).all();
  
  const moneyFundPositions = db.prepare(`
    SELECT m.*, a.name, a.type, ac.platform
    FROM money_fund_positions m
    JOIN assets a ON a.id = m.asset_id
    JOIN accounts ac ON ac.id = m.account_id
  `).all();
  
  const totalFundValue = fundPositions.reduce((sum, p) => sum + p.quantity, 0);
  const totalRepoValue = repoPositions.reduce((sum, r) => sum + r.amount, 0);
  const totalMoneyFundValue = moneyFundPositions.reduce((sum, m) => sum + m.amount, 0);
  const totalValue = totalFundValue + totalRepoValue + totalMoneyFundValue;
  
  const yesterdayProfit = moneyFundPositions.reduce((sum, m) => sum + m.yesterday_profit, 0);
  
  res.json({
    familyCode: access?.access_code,
    totalValue: totalValue.toFixed(2),
    yesterdayProfit: yesterdayProfit.toFixed(2),
    breakdown: {
      fund: { value: totalFundValue.toFixed(2), count: fundPositions.length },
      repo: { value: totalRepoValue.toFixed(2), count: repoPositions.length },
      moneyFund: { value: totalMoneyFundValue.toFixed(2), count: moneyFundPositions.length }
    }
  });
});

app.get('/api/dashboard/breakdown', (req, res) => {
  const fundPositions = db.prepare(`
    SELECT p.*, a.name, a.code, ac.platform
    FROM positions p
    JOIN assets a ON a.id = p.asset_id
    JOIN accounts ac ON ac.id = p.account_id
  `).all();
  
  const repoPositions = db.prepare(`
    SELECT r.*, ac.platform FROM repo_positions r
    JOIN accounts ac ON ac.id = r.account_id
    WHERE r.status = 'active'
  `).all();
  
  const moneyFundPositions = db.prepare(`
    SELECT m.*, a.name, ac.platform FROM money_fund_positions m
    JOIN assets a ON a.id = m.asset_id
    JOIN accounts ac ON ac.id = m.account_id
  `).all();
  
  res.json({
    funds: fundPositions.map(p => ({
      platform: p.platform,
      name: p.name,
      code: p.code,
      value: p.quantity.toFixed(2),
      costValue: p.cost_value.toFixed(2),
      pnl: (p.quantity - p.cost_value).toFixed(2)
    })),
    repos: repoPositions.map(r => ({
      platform: r.platform,
      term: r.term,
      rate: r.rate,
      amount: r.amount.toFixed(2),
      endDate: r.end_date,
      expectedProfit: r.expected_profit.toFixed(2)
    })),
    moneyFunds: moneyFundPositions.map(m => ({
      platform: m.platform,
      name: m.name,
      amount: m.amount.toFixed(2),
      annualRate: m.annual_rate,
      yesterdayProfit: m.yesterday_profit.toFixed(2)
    }))
  });
});

// ====== Historical Snapshots ======

app.post('/api/snapshot', auth, ownerOnly, (req, res) => {
  const { platform, assetType, assetName, assetCode, quantity, costValue, marketValue, pnl, extraData } = req.body;
  
  const id = uuidv4();
  db.prepare(`INSERT INTO positions_snapshot (id, snapshot_date, platform, asset_type, asset_name, asset_code, quantity, cost_value, market_value, pnl, extra_data)
              VALUES (?, date('now'), ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, platform, assetType, assetName, assetCode || null, quantity || 0, costValue || 0, marketValue || 0, pnl || 0, extraData || null);
  
  res.json({ ok: true, snapshotId: id });
});

app.get('/api/snapshot/history', (req, res) => {
  const snapshots = db.prepare(`SELECT * FROM positions_snapshot ORDER BY snapshot_date DESC LIMIT 100`).all();
  res.json({ snapshots });
});

// ====== Serve Pages ======

app.get('/input', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'input.html'));
});

app.get('/family', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'family.html'));
});

app.get('/', (req, res) => {
  res.send(`
    <html><body>
      <h1>财富看板</h1>
      <ul>
        <li><a href="/input">录入页面</a> (管理员)</li>
        <li><a href="/family">家庭查看</a></li>
      </ul>
      <p>家庭码: <strong>${familyCode}</strong></p>
    </body></html>
  `);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on http://localhost:${PORT}`);
  console.log(`录入页面: http://localhost:${PORT}/input`);
  console.log(`家庭查看: http://localhost:${PORT}/family`);
  console.log(`家庭码: ${familyCode}`);
});
