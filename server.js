const express = require('express');
const mysql = require('mysql2');
const crypto = require('crypto');
const app = express();
const port = process.env.PORT || 3000;

// ngrok 또는 외부 접속 시 브라우저 경고 방지 미들웨어
app.use((req, res, next) => {
    res.setHeader('ngrok-skip-browser-warning', 'true');
    next();
});

app.use(express.json());
app.use(express.static('public'));

// DB 접속 정보 - Connection Pool 사용 (자동 재연결)
const db = mysql.createPool({
    host: 'infodb.ansan.ac.kr',
    user: 'i2151002',
    password: 'khwjstk2@',
    port: 3306,
    database: 'db2151002_capstone',
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
});

console.log('FF POS DB 커넥션 풀 연결 정보 설정됨! 🟢');

// ===============================
// [27주차] 매장별 데이터 격리(Multi-Tenant) 스키마 자동 마이그레이션 및 헬퍼
// ===============================
function getStoreId(req) {
    const raw =
        req.headers['x-store-id'] ||
        req.query.store_id ||
        (req.body && !Array.isArray(req.body) ? req.body.store_id : null);
    const parsed = parseInt(raw, 10);
    return !isNaN(parsed) && parsed > 0 ? parsed : 1;
}

function ensureStoreColumn(tableName) {
    db.query(`ALTER TABLE ${tableName} ADD COLUMN store_id INT NOT NULL DEFAULT 1`, (err) => {
        if (!err) {
            console.log(`✅ ${tableName} 테이블에 매장 격리용 store_id 컬럼 추가 완료`);
        } else if (err.errno !== 1060) {
            console.error(`${tableName} store_id 컬럼 확인 오류:`, err.message);
        }
    });
}
ensureStoreColumn('inventory');
ensureStoreColumn('disposal_logs');

// MySQL 형식에 맞는 날짜 변환기 (YYYY-MM-DD HH:mm:ss)
function getMySQLDateTime(date) {
    const formatted =
        date.getFullYear() + '-' +
        String(date.getMonth() + 1).padStart(2, '0') + '-' +
        String(date.getDate()).padStart(2, '0') + ' ' +
        String(date.getHours()).padStart(2, '0') + ':' +
        String(date.getMinutes()).padStart(2, '0') + ':00';
    return formatted;
}

// ===============================
// [기능 1] 바코드 스캔 및 유통기한 계산
// ===============================
app.post('/api/inspect', (req, res) => {
    const { barcode } = req.body;

    // 바코드 규칙에 따라 상품 ID 파싱 (14자리)
    const itemID = barcode.substring(0, 14);
    const last4 = barcode.slice(-4);
    let hour = parseInt(last4.substring(0, 2));
    let day = parseInt(last4.substring(2, 4));

    // 일반 바코드 포맷 스캔 시 NaN 발생 및 저장 오류 방지
    if (isNaN(hour) || isNaN(day) || hour > 23 || day > 31) {
        hour = 0;
        day = new Date().getDate() + 3;
    }

    let now = new Date();
    let year = now.getFullYear();
    let currentMonth = now.getMonth();
    let today = now.getDate();

    // 월/연도 넘어가는 경우 처리
    if (day < today) {
        currentMonth += 1;
    }
    if (currentMonth > 11) {
        currentMonth = 0;
        year += 1;
    }

    const finalExp = new Date(year, currentMonth, day, hour, 0, 0);
    const expDate = getMySQLDateTime(finalExp);

    // 마스터 테이블 및 발주 테이블 조인 조회
    const sql = `
        SELECT p.item_name, IFNULL(o.expected_qty, 0) as expected_qty 
        FROM products_master p 
        LEFT JOIN orders o ON p.item_id = o.item_id 
        WHERE p.item_id = ?`;

    db.query(sql, [itemID], (err, result) => {
        if (err) return res.status(500).send(err);

        const itemName = result.length > 0 ? result[0].item_name : "미등록 상품";
        const expectedQty = result.length > 0 ? result[0].expected_qty : 0;

        res.json({
            barcode,
            itemName,
            expDate,
            expectedQty,
            quantity: 1
        });
    });
});

// ===============================
// [기능 2] 검수 완료 (재고 저장 - 매장별 store_id 분리 저장)
// ===============================
app.post('/api/finalize', (req, res) => {
    const items = Array.isArray(req.body) ? req.body : req.body.items;
    const storeId = getStoreId(req);

    if (!items || items.length === 0) {
        return res.status(400).json({ message: "데이터가 없습니다." });
    }

    const values = [];
    items.forEach(i => {
        // DB에 저장할 때 수량(quantity)만큼 개별 데이터로 쪼개기
        for (let j = 0; j < i.quantity; j++) {
            values.push([
                i.barcode,
                i.itemName,
                i.expDate,
                1, // 각각 낱개(1개)로 취급하여 저장
                'selling',
                storeId
            ]);
        }
    });

    const sql = `
        INSERT INTO inventory 
        (barcode, item_name, expiration_date, quantity, status, store_id)
        VALUES ?
    `;

    db.query(sql, [values], (err) => {
        if (err) {
            console.error("저장 오류:", err);
            return res.status(500).json({ message: "저장 실패", error: err.message });
        }

        console.log(`DB 저장 완료 (store_id: ${storeId}) ✅`);
        res.json({ message: "검수 완료! 재고가 성공적으로 저장되었습니다." });
    });
});

// ===============================
// [기능 3] 전체 재고 조회 (매장별 분리 + 정가 및 마감할인 잔여시간 포함)
// ===============================
app.get('/api/inventory', (req, res) => {
    const storeId = getStoreId(req);
    const currentTime = getMySQLDateTime(new Date());
    const sql = `
        SELECT i.*,
               IFNULL(p.price, 0) as original_price,
               TIMESTAMPDIFF(MINUTE, ?, i.expiration_date) as minutes_left
        FROM inventory i
        LEFT JOIN products_master p ON SUBSTRING(i.barcode, 1, 14) = p.item_id
        WHERE i.status = 'selling' AND i.store_id = ?
        ORDER BY i.expiration_date ASC
    `;

    db.query(sql, [currentTime, storeId], (err, rows) => {
        if (err) return res.status(500).send(err);
        res.json(rows);
    });
});

// ===============================
// [기능 9] 폐기 내역 조회 (매장별 분리)
// ===============================
app.get('/api/disposed', (req, res) => {
    const storeId = getStoreId(req);
    const sql = `
        SELECT * FROM inventory 
        WHERE status = 'expired' AND store_id = ?
        ORDER BY expiration_date DESC
    `;

    db.query(sql, [storeId], (err, rows) => {
        if (err) return res.status(500).send(err);
        res.json(rows);
    });
});

// ===============================
// [기능 4] 폐기 알림 (매장별 분리)
// ===============================
app.get('/api/alerts', (req, res) => {
    const storeId = getStoreId(req);
    const now = new Date();
    const currentTime = getMySQLDateTime(now);

    const sql = `
        SELECT *,
        TIMESTAMPDIFF(MINUTE, ?, expiration_date) as minutes_left
        FROM inventory 
        WHERE status = 'selling' AND store_id = ?
        AND expiration_date <= DATE_ADD(?, INTERVAL 3 HOUR)
        ORDER BY expiration_date ASC
    `;

    db.query(sql, [currentTime, storeId, currentTime], (err, rows) => {
        if (err) return res.status(500).send(err);
        res.json(rows);
    });
});

// ===============================
// [기능 8] 상품 폐기 등록 (매장별 분리 + 로그 이관)
// ===============================
app.post('/api/dispose', (req, res) => {
    const { id } = req.body;
    const storeId = getStoreId(req);

    const sql = `
        UPDATE inventory 
        SET status = 'expired' 
        WHERE id = ? 
        AND status = 'selling'
        AND store_id = ?
    `;

    db.query(sql, [id, storeId], (err, result) => {
        if (err) return res.status(500).send(err);

        // [4주차/27주차] 로깅(History) 저장 (store_id 포함)
        if (result.affectedRows > 0) {
            const logSql = `INSERT INTO disposal_logs (inventory_id, item_name, barcode, store_id) SELECT id, item_name, barcode, store_id FROM inventory WHERE id = ? AND store_id = ?`;
            db.query(logSql, [id, storeId], (err2) => {
                if (err2) console.error('로그 저장 에러:', err2);
            });
        }

        res.json({
            message: result.affectedRows > 0 ? "폐기 처리되었습니다. 🗑️" : "이미 폐기되었거나 없는 상품입니다."
        });
    });
});

// ===============================
// [3/4/27주차] 일괄 폐기 처리 및 로깅 (Batch Dispose - 매장별 분리)
// ===============================
app.post('/api/dispose-all', (req, res) => {
    const { ids } = req.body;
    const storeId = getStoreId(req);
    if (!ids || ids.length === 0) {
        return res.json({ message: "폐기할 상품이 없습니다." });
    }

    const sql = `
        UPDATE inventory 
        SET status = 'expired' 
        WHERE id IN (?) 
        AND status = 'selling'
        AND store_id = ?
    `;

    db.query(sql, [ids, storeId], (err, result) => {
        if (err) return res.status(500).send(err);

        // [4주차/27주차] 다중 로깅(History) 저장 (store_id 포함)
        if (result.affectedRows > 0) {
            const logSql = `INSERT INTO disposal_logs (inventory_id, item_name, barcode, store_id) SELECT id, item_name, barcode, store_id FROM inventory WHERE id IN (?) AND store_id = ?`;
            db.query(logSql, [ids, storeId], (err2) => {
                if (err2) console.error('일괄 로그 저장 에러:', err2);
            });
        }

        res.json({
            message: `총 ${result.affectedRows}개의 상품이 일괄 폐기 완료되었습니다. 🗑️`
        });
    });
});

// ===============================
// [기능 5] 상품 판매 (자동 마감할인 POS - 매장별 분리)
// ===============================
app.post('/api/sale', (req, res) => {
    const { barcode } = req.body;
    const storeId = getStoreId(req);

    // 1. 해당 매장의 유통기한이 가장 임박한 상품 1개 조회 및 원가 가져오기
    const selectSql = `
        SELECT i.id, i.expiration_date, i.item_name, p.price,
               TIMESTAMPDIFF(MINUTE, NOW(), i.expiration_date) as minutes_left
        FROM inventory i
        LEFT JOIN products_master p ON SUBSTRING(i.barcode, 1, 14) = p.item_id
        WHERE i.barcode = ? AND i.status = 'selling' AND i.store_id = ?
        ORDER BY i.expiration_date ASC
        LIMIT 1
    `;

    db.query(selectSql, [barcode, storeId], (err, rows) => {
        if (err) return res.status(500).send(err);
        if (rows.length === 0) {
            return res.json({ success: false, message: "판매 가능한 재고가 없습니다. ❌" });
        }

        const item = rows[0];
        const originalPrice = item.price || 0;
        let salePrice = originalPrice;
        let discountRate = 0;

        // 2시간(120분) 전 30%, 1시간(60분) 전 50% 할인 로직
        if (item.minutes_left <= 60 && item.minutes_left >= -60) {
            discountRate = 50;
        } else if (item.minutes_left <= 120 && item.minutes_left > 60) {
            discountRate = 30;
        }

        if (discountRate > 0) {
            salePrice = Math.floor(originalPrice * (1 - discountRate / 100));
        }

        // 2. 상태 업데이트 및 판매가(sale_price) 기록
        const updateSql = `
            UPDATE inventory 
            SET status = 'sold', sale_price = ?
            WHERE id = ? AND store_id = ?
        `;

        db.query(updateSql, [salePrice, item.id, storeId], (err) => {
            if (err) return res.status(500).send(err);

            let msg = `[정상결제] ${item.item_name}\n결제 금액: ${salePrice}원`;
            if (discountRate > 0) {
                msg = `🎉 마감할인 ${discountRate}% 자동 적용!\n[${item.item_name}]\n원가: ${originalPrice}원 ➔ 결제가: ${salePrice}원`;
            }

            res.json({ success: true, message: msg });
        });
    });
});

// ===============================
// [기능 6] 판매 실적 분석 (매장별 분리)
// ===============================
app.get('/api/analysis', (req, res) => {
    const storeId = getStoreId(req);
    const sql = `
        SELECT 
            item_name,
            SUM(quantity) as total_in,
            SUM(CASE WHEN status = 'sold' THEN quantity ELSE 0 END) as sold_count,
            ROUND(
                (SUM(CASE WHEN status = 'sold' THEN quantity ELSE 0 END) 
                / SUM(quantity)) * 100, 1
            ) as sales_rate
        FROM inventory
        WHERE store_id = ?
        GROUP BY item_name
        HAVING total_in > 0
        ORDER BY sales_rate DESC
    `;

    db.query(sql, [storeId], (err, rows) => {
        if (err) {
            console.error("분석 쿼리 에러:", err);
            return res.status(500).send(err);
        }
        res.json(rows);
    });
});

// ===============================
// [기능 10] 일일 판매 실적 조회 (매장별 분리)
// ===============================
app.get('/api/analysis/daily', (req, res) => {
    const targetDate = req.query.date;
    const storeId = getStoreId(req);
    if (!targetDate) return res.status(400).json({ message: "date 파라미터가 필요합니다." });

    const sql = `
        SELECT 
            item_name,
            SUM(CASE WHEN DATE(created_at) = ? THEN quantity ELSE 0 END) as total_in,
            SUM(CASE WHEN status = 'sold' AND DATE(updated_at) = ? THEN quantity ELSE 0 END) as sold_count,
            SUM(CASE WHEN status = 'expired' AND DATE(updated_at) = ? THEN quantity ELSE 0 END) as expired_count,
            SUM(CASE WHEN status = 'sold' AND DATE(updated_at) = ? THEN sale_price ELSE 0 END) as total_revenue
        FROM inventory
        WHERE store_id = ? AND (DATE(created_at) = ? OR DATE(updated_at) = ?)
        GROUP BY item_name
    `;
    db.query(sql, [targetDate, targetDate, targetDate, targetDate, storeId, targetDate, targetDate], (err, rows) => {
        if (err) return res.status(500).send(err);
        res.json(rows);
    });
});

// ===============================
// [기능 11] AI 스마트 발주 추천 및 로스 경고 (매장별 분리)
// ===============================
app.get('/api/recommendation', (req, res) => {
    const storeId = getStoreId(req);
    const warnings = [];

    // 1. 내일이 공휴일인지 확인
    const holidayCheckSql = `SELECT holiday_name FROM holidays WHERE holiday_date = DATE_ADD(CURDATE(), INTERVAL 1 DAY)`;

    db.query(holidayCheckSql, (err, holidayRes) => {
        if (err) return res.status(500).send(err);

        let tomorrowHoliday = null;
        if (holidayRes.length > 0) {
            tomorrowHoliday = holidayRes[0].holiday_name;
        }

        // 2. 과거 공휴일 폐기 데이터 조회 (해당 매장 기준)
        const holidayExpiredSql = `
            SELECT i.item_name, SUM(i.quantity) as holiday_expired
            FROM inventory i
            JOIN holidays h ON DATE(i.updated_at) = h.holiday_date
            WHERE i.status = 'expired' AND i.store_id = ?
            GROUP BY i.item_name
            HAVING holiday_expired >= 1
        `;

        db.query(holidayExpiredSql, [storeId], (err, hRows) => {
            if (err) return res.status(500).send(err);

            if (tomorrowHoliday) {
                hRows.forEach(row => {
                    warnings.push({
                        type: 'holiday',
                        message: `🚨 내일은 <b>[${tomorrowHoliday}]</b>입니다! 과거 행사/공휴일에 폐기가 잦았던 <b>[${row.item_name}]</b>(${row.holiday_expired}개 폐기)의 발주를 주의하세요.`
                    });
                });
            }

            // 3. 기존 요일별 폐기 데이터 조회 (해당 매장 기준)
            const weekdaySql = `
                SELECT 
                    item_name,
                    DAYOFWEEK(updated_at) as day_of_week,
                    SUM(quantity) as total_expired
                FROM inventory
                WHERE status = 'expired' AND store_id = ?
                GROUP BY item_name, day_of_week
                ORDER BY total_expired DESC
            `;

            db.query(weekdaySql, [storeId], (err, wRows) => {
                if (err) return res.status(500).send(err);

                const dayNames = ['-', '일', '월', '화', '수', '목', '금', '토'];
                wRows.forEach(row => {
                    if (row.total_expired >= 1) {
                        warnings.push({
                            type: 'weekday',
                            message: `🚨 <b>${dayNames[row.day_of_week]}요일</b> 집중 폐기 경고: <b>[${row.item_name}]</b> (${row.total_expired}개 폐기 이력 확인됨)`
                        });
                    }
                });

                res.json(warnings);
            });
        });
    });
});

// ===============================
// [기능 12] 전체 공휴일 목록 조회 (달력 UI 표시용)
// ===============================
app.get('/api/holidays', (req, res) => {
    db.query("SELECT holiday_date FROM holidays", (err, rows) => {
        if (err) return res.status(500).send(err);

        const holidayDates = rows.map(r => {
            const d = new Date(r.holiday_date);
            return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        });

        res.json(holidayDates);
    });
});

// ===============================
// [기능 7] 서버/DB 시간 동기화 확인용
// ===============================
app.get('/api/db-time', (req, res) => {
    db.query("SELECT NOW() as db_now", (err, result) => {
        if (err) return res.status(500).send(err);
        res.json({
            node_now: new Date(),
            db_now: result[0].db_now
        });
    });
});

// ISO 주차 문자열('YYYY-Www')을 해당 주의 월요일~일요일 범위로 변환하는 헬퍼
function getISOWeekRange(weekStr) {
    const match = /^(\d{4})-W(\d{2})$/.exec(weekStr || '');
    if (!match) return null;
    const year = parseInt(match[1], 10);
    const week = parseInt(match[2], 10);
    const jan4 = new Date(Date.UTC(year, 0, 4));
    const jan4Day = jan4.getUTCDay() || 7; // 월=1 .. 일=7
    const week1Monday = new Date(jan4);
    week1Monday.setUTCDate(jan4.getUTCDate() - jan4Day + 1);
    const start = new Date(week1Monday);
    start.setUTCDate(week1Monday.getUTCDate() + (week - 1) * 7);
    const end = new Date(start);
    end.setUTCDate(start.getUTCDate() + 6);
    const fmt = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    return { start: `${fmt(start)} 00:00:00`, end: `${fmt(end)} 23:59:59` };
}

// ===============================
// [4/27/28주차] 폐기 이력(disposal_logs) 일별·주별·월별 조회 · 필터 · TOP3 집계 API (매장별 분리)
// ===============================
app.get('/api/logs', (req, res) => {
    const storeId = getStoreId(req);
    const period = req.query.period || 'all'; // all, daily, weekly, monthly
    const dateVal = (req.query.date || '').trim();
    const weekVal = (req.query.week || '').trim();
    const startDate = (req.query.startDate || '').trim();
    const endDate = (req.query.endDate || '').trim();
    const monthVal = (req.query.month || '').trim();
    const search = (req.query.search || '').trim();

    const whereClauses = ['store_id = ?'];
    const params = [storeId];

    if (period === 'daily' && dateVal) {
        whereClauses.push('DATE(disposed_at) = ?');
        params.push(dateVal);
    } else if (period === 'weekly') {
        if (startDate && endDate) {
            whereClauses.push('disposed_at >= ? AND disposed_at <= ?');
            params.push(`${startDate} 00:00:00`, `${endDate} 23:59:59`);
        } else if (weekVal) {
            const range = getISOWeekRange(weekVal);
            if (range) {
                whereClauses.push('disposed_at >= ? AND disposed_at <= ?');
                params.push(range.start, range.end);
            }
        }
    } else if (period === 'monthly' && monthVal) {
        whereClauses.push("DATE_FORMAT(disposed_at, '%Y-%m') = ?");
        params.push(monthVal);
    }

    if (search) {
        whereClauses.push('(item_name LIKE ? OR barcode LIKE ?)');
        const likeTerm = `%${search}%`;
        params.push(likeTerm, likeTerm);
    }

    const whereSql = whereClauses.join(' AND ');

    const listSql = `
        SELECT id, inventory_id, item_name, barcode, disposed_at
        FROM disposal_logs
        WHERE ${whereSql}
        ORDER BY disposed_at DESC
        LIMIT 300
    `;
    const countSql = `SELECT COUNT(*) as totalCount FROM disposal_logs WHERE ${whereSql}`;
    const topSql = `
        SELECT item_name, COUNT(*) as count
        FROM disposal_logs
        WHERE ${whereSql}
        GROUP BY item_name
        ORDER BY count DESC
        LIMIT 3
    `;

    db.query(listSql, params, (err, logs) => {
        if (err) return res.status(500).send(err);
        db.query(countSql, params, (err2, countRows) => {
            if (err2) return res.status(500).send(err2);
            db.query(topSql, params, (err3, topItems) => {
                if (err3) return res.status(500).send(err3);
                res.json({
                    logs,
                    totalCount: countRows && countRows[0] ? Number(countRows[0].totalCount) : logs.length,
                    topItems: topItems || []
                });
            });
        });
    });
});

// 2026-01 ~ 2026-10 시계열 데이터 자동 시딩 보장 헬퍼
let seedingPromise = null;
function ensure2026DataSeeded(callback) {
    db.query("SELECT COUNT(*) as cnt FROM inventory WHERE item_name = '혜자로운 도시락' AND status IN ('sold', 'expired')", (err, rows) => {
        if (!err && rows && rows[0].cnt === 0) {
            if (!seedingPromise) {
                console.log('2026-01 ~ 2026-10 시계열 더미 데이터 자동 적재를 시작합니다...');
                const seedJanToOct2026 = require('./seed_2026_01_to_10.js');
                seedingPromise = seedJanToOct2026()
                    .catch(e => console.error('시딩 오류:', e))
                    .finally(() => { seedingPromise = null; });
            }
            seedingPromise.then(() => callback());
        } else {
            const addNewProducts = require('./add_new_products.js');
            addNewProducts().catch(() => {}).finally(() => callback());
        }
    });
}

// ===============================
// [20~27주차] 월간(기간별) 실적 분석 및 발주 개편 추천 API (매장별 분리)
// ===============================
app.get('/api/analysis/monthly', (req, res) => {
    const targetMonth = req.query.month || '2025-10';
    const storeId = getStoreId(req);

    ensure2026DataSeeded(() => {
        const sql = `
            SELECT 
                item_name,
                SUM(quantity) as total_in,
                SUM(CASE WHEN status = 'sold' THEN quantity ELSE 0 END) as sold_count,
                SUM(CASE WHEN status = 'expired' THEN quantity ELSE 0 END) as expired_count,
                ROUND(SUM(CASE WHEN status = 'sold' THEN quantity ELSE 0 END) / SUM(quantity) * 100, 1) as sales_rate,
                SUM(CASE WHEN status = 'sold' THEN IFNULL(sale_price, 0) ELSE 0 END) as total_revenue
            FROM inventory
            WHERE store_id = ? AND DATE_FORMAT(created_at, '%Y-%m') = ?
            GROUP BY item_name
            HAVING total_in > 0
            ORDER BY sales_rate DESC, sold_count DESC
        `;
        db.query(sql, [storeId, targetMonth], (err, rows) => {
            if (err) return res.status(500).send(err);
            res.json(rows);
        });
    });
});

// ===============================
// [22~27주차] 1년(4계절) 계절별 인기/비인기 통계 및 발주 전략 API (매장별 분리)
// ===============================
app.get('/api/analysis/seasonal', (req, res) => {
    const season = req.query.season || 'spring';
    const storeId = getStoreId(req);
    let months = [3, 4, 5];
    if (season === 'summer') months = [6, 7, 8];
    else if (season === 'autumn') months = [9, 10, 11];
    else if (season === 'winter') months = [12, 1, 2];

    ensure2026DataSeeded(() => {
        const sql = `
            SELECT 
                item_name,
                SUM(quantity) as total_in,
                SUM(CASE WHEN status = 'sold' THEN quantity ELSE 0 END) as sold_count,
                SUM(CASE WHEN status = 'expired' THEN quantity ELSE 0 END) as expired_count,
                ROUND(SUM(CASE WHEN status = 'sold' THEN quantity ELSE 0 END) / SUM(quantity) * 100, 1) as sales_rate,
                SUM(CASE WHEN status = 'sold' THEN IFNULL(sale_price, 0) ELSE 0 END) as total_revenue
            FROM inventory
            WHERE store_id = ?
              AND created_at >= '2025-10-01 00:00:00' 
              AND created_at <= '2026-10-31 23:59:59'
              AND MONTH(created_at) IN (?)
            GROUP BY item_name
            HAVING total_in > 0
            ORDER BY sales_rate DESC, sold_count DESC
        `;
        db.query(sql, [storeId, months], (err, rows) => {
            if (err) return res.status(500).send(err);
            res.json(rows);
        });
    });
});

// 서버 시작 시 2026-01 ~ 2026-10 데이터가 비어있으면 자동 시딩 실행
ensure2026DataSeeded(() => {});

// ===============================
// [23~27주차] 매장별 로그인 및 회원가입 기능 - Salt + Scrypt 단방향 암호화 적용
// ===============================
function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derivedKey = crypto.scryptSync(password, salt, 64).toString('hex');
    return `${salt}:${derivedKey}`;
}

function verifyPassword(password, storedPassword) {
    if (!storedPassword) return false;
    if (!storedPassword.includes(':')) {
        return password === storedPassword;
    }
    const [salt, key] = storedPassword.split(':');
    const keyBuffer = Buffer.from(key, 'hex');
    const derivedKey = crypto.scryptSync(password, salt, 64);
    return crypto.timingSafeEqual(keyBuffer, derivedKey);
}

const createStoresTableSql = `
    CREATE TABLE IF NOT EXISTS stores (
        id INT AUTO_INCREMENT PRIMARY KEY,
        username VARCHAR(50) NOT NULL UNIQUE,
        password VARCHAR(255) NOT NULL,
        store_name VARCHAR(100) NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
`;
db.query(createStoresTableSql, (err) => {
    if (err) console.error('stores 테이블 생성 확인 중 오류:', err.message);
    else console.log('stores (매장 회원) 테이블 준비 완료 ✅');
});

// [회원가입 API] 아이디, 비밀번호(Salt+Scrypt 단방향 해시 암호화), 비밀번호 확인, 매장이름
app.post('/api/auth/register', (req, res) => {
    const { username, password, passwordConfirm, storeName } = req.body;

    if (!username || !password || !passwordConfirm || !storeName) {
        return res.status(400).json({ success: false, message: '모든 항목을 입력해주세요.' });
    }
    if (password !== passwordConfirm) {
        return res.status(400).json({ success: false, message: '비밀번호와 비밀번호 확인이 일치하지 않습니다.' });
    }

    const encryptedPassword = hashPassword(password);
    const insertSql = `
        INSERT INTO stores (username, password, store_name) 
        VALUES (?, ?, ?)
        ON DUPLICATE KEY UPDATE password = VALUES(password), store_name = VALUES(store_name), created_at = CURRENT_TIMESTAMP
    `;
    db.query(insertSql, [username, encryptedPassword, storeName], (err2) => {
        if (err2) return res.status(500).json({ success: false, message: '회원가입 저장 중 오류가 발생했습니다.' });

        db.query('SELECT id, username, store_name FROM stores WHERE username = ? LIMIT 1', [username], (err3, rows) => {
            if (err3 || !rows || rows.length === 0) {
                return res.json({
                    success: true,
                    message: '매장 회원가입이 완료되었습니다!',
                    user: { username, storeName }
                });
            }
            const registered = rows[0];
            // 최초 등록된 1호 매장이 id !== 1인 경우 기존 1년치 기본 시뮬레이션 데이터(store_id=1)를 자동 연결
            db.query('SELECT COUNT(*) as total FROM stores', (err4, countRows) => {
                if (!err4 && countRows && countRows[0].total === 1 && registered.id !== 1) {
                    db.query('UPDATE inventory SET store_id = ? WHERE store_id = 1', [registered.id], () => {});
                    db.query('UPDATE disposal_logs SET store_id = ? WHERE store_id = 1', [registered.id], () => {});
                }
                res.json({
                    success: true,
                    message: '매장 회원가입이 완료되었습니다!',
                    user: {
                        id: registered.id,
                        username: registered.username,
                        storeName: registered.store_name
                    }
                });
            });
        });
    });
});

// [로그인 API] 아이디 조회 후 암호화 해시 대조 및 매장이름·매장ID 반환
app.post('/api/auth/login', (req, res) => {
    const { username, password } = req.body;

    if (!username || !password) {
        return res.status(400).json({ success: false, message: '아이디와 비밀번호를 입력해주세요.' });
    }

    const sql = `SELECT id, username, password, store_name FROM stores WHERE username = ? LIMIT 1`;
    db.query(sql, [username], (err, rows) => {
        if (err) return res.status(500).json({ success: false, message: 'DB 조회 오류가 발생했습니다.' });
        if (rows.length === 0) {
            return res.status(401).json({ success: false, message: '아이디 또는 비밀번호가 올바르지 않습니다.' });
        }

        const store = rows[0];
        if (!verifyPassword(password, store.password)) {
            return res.status(401).json({ success: false, message: '아이디 또는 비밀번호가 올바르지 않습니다.' });
        }

        if (!store.password.includes(':')) {
            const upgradedHash = hashPassword(password);
            db.query(`UPDATE stores SET password = ? WHERE id = ?`, [upgradedHash, store.id], () => {});
        }

        res.json({
            success: true,
            message: `${store.store_name} 로그인 성공!`,
            user: {
                id: store.id,
                username: store.username,
                storeName: store.store_name
            }
        });
    });
});

app.listen(port, () => {
    console.log(`FF POS 서버 실행 중: http://localhost:${port}`);
});
