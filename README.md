# مخزون المحل (Node.js + SQLite WAL)

تطبيق ويب لإدارة مخزون المحلات الصغيرة بين **المحل** و**المستودع**، مع مسح الباركود، وحساب المبيعات والأرباح حسب سعر الصرف، وخادم **Node.js** مع قاعدة بيانات **SQLite** (بوضع `WAL` ونسخ احتياطي يومي تلقائي).

## المتطلبات
- **Node.js 22.13+** أو **Node.js 24 LTS** (يعتمد على وحدة `node:sqlite` المدمجة دون الحاجة لأي حزم `npm` خارجية).

## التشغيل المحلي للتجربة
```bash
node server.js
```
ثم افتح المتصفح على: `http://localhost:3000`

## النشر على VPS (موصى به)

1. **إنشاء مجلد ثابت لقاعدة البيانات خارج مجلد الكود** (حتى لا تتأثر البيانات عند تحديث الملفات):
   ```bash
   sudo mkdir -p /var/lib/shop-inventory/backups
   sudo chown -R $USER:$USER /var/lib/shop-inventory
   ```

2. **إنشاء ملف `.env` بجانب `server.js`:**
   ```bash
   cp .env.example .env
   nano .env
   ```
   اضبط القيم التالية:
   ```env
   PORT=3000
   HOST=127.0.0.1
   DB_PATH=/var/lib/shop-inventory/shop.db
   BACKUP_DIR=/var/lib/shop-inventory/backups
   BACKUP_KEEP=14
   AUTH_PIN=ضع_رمز_دخول_قوي_هنا
   ```

3. **تشغيل التطبيق بشكل دائم عبر PM2:**
   ```bash
   npm install -g pm2
   pm2 start server.js --name shop-inventory
   pm2 save
   pm2 startup
   ```

4. **تفعيل `HTTPS` مجاني عبر Caddy** (ضروري لعمل الكاميرا المباشرة على الهاتف):
   ثبّت Caddy ثم ضع في `/etc/caddy/Caddyfile`:
   ```caddyfile
   shop.example.com {
       reverse_proxy 127.0.0.1:3000
   }
   ```
   ثم أعد تحميل Caddy:
   ```bash
   sudo systemctl reload caddy
   ```
   سيصدر Caddy شهادة SSL تلقائيًا، وسيعمل التطبيق والباركود بالكاميرا على الهاتف فورًا.

## النسخ الاحتياطي
- ينشئ الخادم تلقائيًا نسخة يومية متسقة عبر `sqlite.backup` في `BACKUP_DIR` بصيغة `shop-YYYY-MM-DD.db` ويحتفظ بآخر `BACKUP_KEEP` نسخة (14 يومًا افتراضيًا).
- يمكنك أيضًا تنزيل نسخة احتياطية فورية في أي وقت من تبويب **📊 تقارير** داخل التطبيق.
