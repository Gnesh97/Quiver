# AGENTS.md — Quiver Geliştirme ve Skill Rehberi

> **Tek Doğruluk Kaynağı:** Mimari kapsam, veri modeli ve sürüm kabul kriterleri için kök dizindeki `agent_control_plane_master_roadmap_v1_4.md` (v1.4) belgesi esastır. Bu belge repoda **yoktur** (`.gitignore`); yalnız proje sahibinin yerel kopyasında bulunur. Belge yoksa bu dosyadaki kurallar ve [CONTRIBUTING.md](CONTRIBUTING.md) geçerlidir. Bu dosya, repoda çalışan tüm AI kodlama ajanlarının (Codex CLI, Claude Code, Antigravity CLI) uyması gereken çalışma kurallarını ve hangi durumda hangi global skill'i kullanacağını belirler.

---

## 1. Temel Çalışma Disiplini

1. **Sürüm ve Faz Kilidi (Katı Kural):** Faz 0 – 3B ve Faz 4 (Dilim A) tamamlandı. Geliştirme artık sürüm sırasıyla ilerler: **v0.1.0 → v0.2.0 → v0.3.0 → v0.4.0 → v0.5.0 → v0.6.x → v0.7.0 (aktif) → sonraki sürümler**. **Settings > AI accounts > Add account** ile eklenen her Claude Code veya Codex CLI hesabı için ayrı bir `claudeConfigDir` veya `codexHome` dizini kullan. Aktif sürümün tüm maddeleri ve **Kabul Kriterleri (DoD)** tamamlanıp test edilmeden sonraki sürümden dosya, tablo veya soyutlama oluşturma. Aşağıdaki tablolardaki "Aktif Fazlar" sütunu, skill'in ilgili olduğu katmanı gösteren tarihsel bilgidir.
2. **Önce Şema, Sonra Kod:** Her özellikte önce `packages/shared` içindeki Zod şemalarını ve gerekiyorsa `apps/daemon` SQLite migrasyonunu güncelle; ardından uygulama kodunu yaz.
3. **BYO-Subscription Odağı:** İlk sürümlerde `openai-compat` / ham HTTP API veya `apps/cli` kapsam dışıdır. Tüm orkestrasyon mevcut abonelik CLI'ları (`codex-cli`, `claude-code`, `antigravity-cli`) üzerinden yürütülür; `AdapterContract` ileride genişletilebilir biçimde soyut tutulur.
4. **Deterministik Test + Golden Trace:** `packages/core` mantığı ve `packages/adapters` parser/hata sınıflandırıcıları harici LLM çağrısı gerektirmeden `vitest` ve maskelenmiş kayıtlı akış fikstürleriyle doğrulanmalıdır.
5. **Temiz Teslimat:** Her görev sonunda `tsc --noEmit`, ilgili `vitest` paketi ve build kontrolünü çalıştır; kırık derleme bırakma.
6. **Kodlama Modu (`ponytail` + `caveman`):** Kod yazarken, düzeltirken veya incelerken aşırı mühendisliği önlemek için **`ponytail`** skill'ini (görevi tam çözen en küçük değişiklik), iletişimde gereksiz dolguyu kesip teknik gerçekleri koruyarak kısa/net yanıt vermek için **`caveman`** skill'ini kullan.

---

## 2. Skill Yönlendirme Matrisi (Hangi Skill Nerede Kullanılır?)

Global olarak kurulu skill'leri **yalnızca ilgili olduğu katman ve fazda** kullan. Gereksiz skill tetiklemekten ve aynı anda çakışan UI/mimari kuralları karıştırmaktan kaçın.

### A. Mimari, Monorepo ve Backend (`apps/daemon`, `packages/*`)
| Skill | Kullanım Alanı | Aktif Fazlar |
| :--- | :--- | :--- |
| **`pnpm`** | Monorepo workspace yönetimi, `workspace:*` bağımlılıkları, kök ve paket script'leri. | Faz 0 – 4 |
| **`hono`** | `apps/daemon` HTTP/WS rotaları, middleware'ler (`Host`/`Origin` + Bearer Token kontrolü), hata yönetimi. | Faz 0 – 4 |
| **`zod`** | `packages/shared` kontratları (`Workspace`, `Task`, `TaskRun`, `Event`, `AdapterContract`, `Inbox`), YAML doğrulama. | Faz 0 – 4 |
| **`latency-critical-systems`** | Daemon olay akışı, JSONL yazıcı, süreç ağacı sonlandırma, WebSocket backpressure ve yüksek hızlı `ripgrep` taramaları. | Faz 0 – 3 |
| **`mcp-builder`** | Daemon içi **Unified Memory MCP** (`memory_search`, `memory_add`, `memory_supersede`), **Control Plane MCP** araçları ve `packages/mcp-bridge` tasarımı. | **Yalnızca Faz 3A+** |

### B. Masaüstü Kokpit Arayüzü (`apps/desktop`)
| Skill | Kullanım Alanı | Aktif Fazlar |
| :--- | :--- | :--- |
| **`vercel-composition-patterns`** | 3 panelli kokpit düzeni, Dry-Run önizleme kartı, Kanıt Paketi, `Inbox` ve karmaşık React bileşen hiyerarşisi. *(Not: Proje Electron + Vite SPA'dır; Next.js/SSR kalıpları uygulanmaz.)* | Faz 0 – 4 |
| **`tailwind-4-docs`** | Tailwind CSS v4 sözdizimi, `@theme` ve CSS değişkenleri referansı. | Faz 0 – 4 |
| **`shadcn`** | Kokpit temel UI bileşenleri (Komut Paleti `Ctrl+K`, dialog, rozetler, sekmeler, butonlar). | Faz 1A – 4 |
| **`frontend-design`** & **`impeccable`** | Kokpit görsel hiyerarşisi, yoğun bilgi sunumu (log/diff/durum rozetleri) ve arayüz cilası. | Faz 1A – 4 |
| **`electron-builder`** | Windows, macOS ve Linux için imzalı Electron + sidecar daemon paketleme ve dağıtım ayarları. | **Yalnızca Faz 4** |

### C. Güvenlik, Git ve Kalite Güvencesi (Tüm Katmanlar)
| Skill | Kullanım Alanı | Aktif Fazlar |
| :--- | :--- | :--- |
| **`security-and-hardening`** | Per-boot Bearer Token, `Host`/`Origin` doğrulaması, PII/Secret maskeleme, worktree `.env` izolasyonu, Permission Bridge. | Faz 0 – 4 |
| **`security-review`** | Her faz sonunda daemon uçları, IPC yüzeyi, dosya yolu doğrulamaları (path traversal) ve alt süreç argümanlarının denetimi. | Faz 0 – 4 |
| **`git-workflow`** | Temiz commit disiplini, dal yönetimi, Merge Queue rebase/conflict stratejileri. | Faz 0 – 4 |
| **`using-git-worktrees`** | `WorktreeManager` tasarımı, kirli repo kontrolü, izole worktree yaşam döngüsü ve temizliği. | Faz 0 – 3 |
| **`vitest`** & **`tdd-workflow`** | `packages/core` birim testleri, 2D yönlendirici testleri ve `packages/adapters` Golden Trace Replay testleri. | Faz 0 – 4 |
| **`playwright-best-practices`** | Electron (`_electron.launch`) uçtan uca kokpit testleri (3 panel akışı, diff yorumu, inbox onayı). | **Faz 1A sonu – 4** |
| **`systematic-debugging`** | Süreç zombileri, WebSocket kopmaları, Windows ConPTY / Job Object veya SQLite kilitlenme hatalarının kök neden analizi. | İhtiyaç halinde |
| **`verification-before-completion`** | Her görev ve faz kapanışında DoD maddelerinin, tip kontrolünün ve testlerin fiilen çalıştırılıp doğrulanması. | Her görev sonu |
| **`ponytail`** | Kod yazma, hata düzeltme ve refactor sırasında YAGNI / en küçük yeterli değişiklik disiplini (gereksiz soyutlama ve şişkinlikten kaçınma). | Kod yazarken (Faz 0 – 4) |
| **`caveman`** | Teknik gerçekleri eksiksiz koruyarak dolgusuz, doğrudan ve düşük token tüketimli özet/yanıt dili. | Kod yazarken (Faz 0 – 4) |

### D. Açık Kaynak ve Sürüm Süreci (Faz 4)
| Skill | Kullanım Alanı | Aktif Fazlar |
| :--- | :--- | :--- |
| **`oss-launch`** | Açık kaynak lansman hazırlığı, README, `CONTRIBUTING.md` ve adaptör yazma kılavuzu. | **Yalnızca Faz 4** |
| **`opensource-pipeline`** | GitHub Actions CI/CD, çoklu işletim sistemi test/build hatları. | **Yalnızca Faz 4** |
| **`changelog-automation`** | Semantik sürümleme ve otomatik changelog üretimi. | **Yalnızca Faz 4** |

---

## 3. Global Skill Bulunmayan Alanlar İçin Proje İçi Kısıtlar

Aşağıdaki alanlarda dış skill yerine doğrudan bu teknik kurallar bağlayıcıdır:

### Electron Mimari Sınırı (`apps/desktop`)
* **İnce İstemci Kuralı:** İş mantığı, SQLite erişimi, `git worktree`, CLI süreçleri ve `node-pty` **asla** Electron `main` veya `renderer` sürecine konmaz; tamamı bağımsız `apps/daemon` sidecar Node sürecinde çalışır.
* **Güvenlik Varsayılanları:** `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false` zorunludur.
* **Dar IPC Yüzeyi:** `main` ↔ `preload` ↔ `renderer` IPC hattı yalnızca yerel masaüstü işleri içindir (sidecar daemon başlatma/durum, klasör seçici, OS bildirimi, VS Code'da açma). Bearer Token'ı `main` üretir, daemon'a stdin ile verir ve `safeStorage` ile şifreli saklar; `runtime.json` yalnız port/PID taşır, token diske düz yazılmaz.
* **Dinamik CSP:** Renderer, `127.0.0.1` üzerindeki daemon HTTP/WS uçlarına bağlanır; CSP `connect-src` başlığı `onHeadersReceived` ile `runtime.json`'daki aktif daemon portuna dinamik izin vermelidir.

### SQLite (`better-sqlite3`) ve Depolama Kuralları (`apps/daemon`)
* **Tek Senkron Bağlantı:** Tüm veritabanı erişimi yalnızca `apps/daemon` içinde tek senkron `better-sqlite3` bağlantısı üzerinden yapılır.
* **Açılış Pragma'ları:** Her bağlantıda `journal_mode = WAL`, `synchronous = NORMAL`, `foreign_keys = ON`, `busy_timeout = 5000` ayarlanır.
* **Sorgu ve İşlem Güvenliği:** Tüm sorgular parametreli (`.prepare()`) yazılır; çok adımlı yazma işlemleri `db.transaction()` içine alınır.
* **Migrasyonlar:** İleri yönlü numaralı SQL dosyalarıyla (`001_init.sql`, ...) ve `PRAGMA user_version` (veya `schema_migrations`) ile yürütülür.
* **FTS5 (`memory_items`):** External content (`content='memory_items'`, tamsayı `rowid` eşleştirmeli) ve `AFTER INSERT/UPDATE/DELETE` tetikleyicileriyle senkron tutulur; kullanıcıdan gelen `MATCH` sorguları FTS5 sözdizimi hatasını önlemek için tokenize/escape edilir.
* **Ham Akış Ayrımı:** Ham CLI stdout/stderr çıktıları ve büyük diff blokları SQLite'a değil, `data/runs/<run_id>.jsonl` dosyalarına yazılır; SQLite yalnızca yapılandırılmış olay özetlerini ve ofsetleri tutar.

### Süreç Yönetimi, Diff ve Terminal (`node-pty`, `xterm.js`, CodeMirror 6)
* **Süreç Ağacı Temizliği:** Alt süreçler sonlandırılırken `SIGTERM → kısa bekleme → OS süreç grubu (Unix) / Windows Job Object` sırası izlenir; zombi süreç bırakılmaz.
* **Crash Recovery:** Daemon her başlangıcında SQLite'ta `running` kalmış yetim `task_runs` kayıtlarını, canlı PID'leri ve kilitli `worktree`'leri otomatik uzlaştırır.
* **Yapılandırılmış Çıktı Önceliği:** Destekleyen CLI'larda JSON/event stream okunur; `node-pty` yalnızca etkileşimli akışlar ve gömülü `xterm.js` kaçış terminali için kullanılır.
* **CodeMirror 6 (Diff):** Sağ paneldeki diff görünümü hafif tutulur; satır içi yorumlar (`diff_comments`) satır aralığı ve dosya yolu referansıyla `tasks`/`task_runs` akışına bağlanır.

---

## 4. Hızlı Doğrulama Komutları (Standart)

Her değişiklik sonrası ajan aşağıdaki doğrulama akışını çalıştırmalıdır:
```bash
pnpm typecheck     # Tüm workspace paketlerinde tsc --noEmit
pnpm test          # Vitest birim + Golden Trace Replay testleri
pnpm build         # Paket ve uygulama derleme kontrolü
```