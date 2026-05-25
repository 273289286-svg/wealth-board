# 雪球持仓家庭看板

把雪球基金和中信证券的持仓汇总，用二维码分享给家人查看。

## 功能
- 截图识别：上传雪球/中信截图，OCR 识别持仓
- 家庭看板：6位家庭码查看持仓汇总
- 支持基金、国债逆回购、货币基金

## 技术栈
- Node.js + Express
- SQLite
- Tesseract.js OCR

## 快速部署

### 本地运行
```bash
npm install
npm start
# 访问 http://localhost:7777
```

### 云端部署 (Railway/Render)
- Push 到 GitHub
- 连接 Railway/Render
- 自动部署
