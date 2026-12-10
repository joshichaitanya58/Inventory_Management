const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
require('dotenv').config();

const legacyDefaultHashes = [
    '$2b$10$ajmU5sCNO2sZRZjEhHJUBOeBOJ3pnJMYwYAuBZ809ZdcR3ZMd2vj.',
    '$2b$10$wANysdqZdhntLvJb/ozk/O/BM44/zPr.923UudGkv2cVojhLSU2oO',
    '$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy'
];

function getDbPort() {
    if (process.env.DB_PORT) return Number(process.env.DB_PORT);
    if ((process.env.DB_HOST || '').toLowerCase().includes('tidbcloud.com')) return 4000;
    return 3306;
}

function getSslConfig() {
    if (process.env.DB_SSL === 'false') return undefined;
    const isTiDb = (process.env.DB_HOST || '').toLowerCase().includes('tidbcloud.com');
    if (process.env.DB_SSL === 'true' || isTiDb) {
        return {
            minVersion: 'TLSv1.2',
            rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false'
        };
    }
    return undefined;
}

async function ensureIndex(connection, database, table, indexName, columnsSql) {
    const [existing] = await connection.query(
        `SELECT 1 FROM INFORMATION_SCHEMA.STATISTICS
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
        [database, table, indexName]
    );
    if (!existing.length) {
        await connection.query(`CREATE INDEX \`${indexName}\` ON \`${table}\` (${columnsSql})`);
    }
}

async function migrateExistingSchema(connection, database) {
    const [roleCols] = await connection.query(
        `SELECT COLUMN_TYPE FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users' AND COLUMN_NAME = 'role'`,
        [database]
    );
    if (roleCols.length && !roleCols[0].COLUMN_TYPE.includes("'inventory'")) {
        await connection.query(
            "ALTER TABLE users MODIFY COLUMN role ENUM('admin', 'manager', 'employee', 'inventory') NOT NULL"
        );
    }

    const [bizCols] = await connection.query(
        `SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users' AND COLUMN_NAME = 'business_id'`,
        [database]
    );
    if (!bizCols.length) {
        await connection.query('ALTER TABLE users ADD COLUMN business_id INT DEFAULT NULL');
    }

    const [assetCols] = await connection.query(
        `SELECT COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'business_info' AND COLUMN_NAME IN ('logo_url', 'stamp_url')`,
        [database]
    );
    for (const col of assetCols) {
        if (col.DATA_TYPE !== 'mediumtext' && col.DATA_TYPE !== 'longtext') {
            await connection.query(`ALTER TABLE business_info MODIFY COLUMN \`${col.COLUMN_NAME}\` MEDIUMTEXT`);
        }
    }

    await ensureIndex(connection, database, 'users', 'idx_users_business_role', 'business_id, role');
    await ensureIndex(connection, database, 'employees', 'idx_employees_business', 'business_id');
    await ensureIndex(connection, database, 'employees', 'idx_employees_user', 'user_id');
    await ensureIndex(connection, database, 'products', 'idx_products_business_stock', 'business_id, stock_quantity, name');
    await ensureIndex(connection, database, 'orders', 'idx_orders_business_created', 'business_id, created_at');
    await ensureIndex(connection, database, 'orders', 'idx_orders_employee_created', 'employee_id, created_at');
    await ensureIndex(connection, database, 'active_sessions', 'idx_active_sessions_lookup', 'user_id, is_active, login_time');
    await ensureIndex(connection, database, 'sessions', 'idx_sessions_expires', 'expires');
}

async function openDatabaseConnection(database) {
    const baseConfig = {
        host: process.env.DB_HOST,
        port: getDbPort(),
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        ssl: getSslConfig(),
        connectTimeout: 10000
    };

    try {
        return await mysql.createConnection({ ...baseConfig, database });
    } catch (error) {
        if (error.code !== 'ER_BAD_DB_ERROR') throw error;
        const conn = await mysql.createConnection(baseConfig);
        await conn.query(`CREATE DATABASE IF NOT EXISTS \`${database}\``);
        await conn.query(`USE \`${database}\``);
        return conn;
    }
}

function splitSqlStatements(rawSql) {
    const withoutComments = rawSql.replace(/^\s*--.*$/gm, '');
    return withoutComments
        .split(/;\s*(?:\r?\n|$)/)
        .map(stmt => stmt.trim())
        .filter(stmt => stmt && !/^CREATE\s+DATABASE\b/i.test(stmt) && !/^USE\b/i.test(stmt));
}

async function initializeDatabase() {
    let connection;
    try {
        const database = process.env.DB_NAME || 'bill_generator_db';
        if (!/^[A-Za-z0-9_]+$/.test(database)) {
            throw new Error('DB_NAME may contain only letters, numbers, and underscores.');
        }
        if (!process.env.DB_HOST || !process.env.DB_USER) {
            throw new Error('DB_HOST and DB_USER must be configured.');
        }

        connection = await openDatabaseConnection(database);

        const sqlFilePath = path.join(__dirname, '..', 'queries.sql');
        const statements = splitSqlStatements(fs.readFileSync(sqlFilePath, 'utf8'));
        for (const stmt of statements) {
            await connection.query(stmt);
        }
        await migrateExistingSchema(connection, database);

        await connection.query(
            'UPDATE users SET account_status = ? WHERE password IN (?, ?, ?)',
            ['inactive', ...legacyDefaultHashes]
        );

        const adminUsername = process.env.ADMIN_USERNAME;
        const adminPassword = process.env.ADMIN_PASSWORD;
        if (Boolean(adminUsername) !== Boolean(adminPassword)) {
            throw new Error('Set both ADMIN_USERNAME and ADMIN_PASSWORD to provision an admin account.');
        }
        if (adminUsername) {
            if (adminUsername.trim().length < 3 || adminUsername.trim().length > 50 ||
                adminPassword.length < 8 || Buffer.byteLength(adminPassword, 'utf8') > 72) {
                throw new Error('ADMIN_USERNAME must be 3-50 characters and ADMIN_PASSWORD 8-72 bytes.');
            }
            const [existing] = await connection.query(
                'SELECT id, role, password FROM users WHERE username = ?',
                [adminUsername.trim()]
            );
            if (existing.length === 0) {
                const passwordHash = await bcrypt.hash(adminPassword, 10);
                await connection.query(
                    "INSERT INTO users (username, password, role, account_status) VALUES (?, ?, 'admin', 'active')",
                    [adminUsername.trim(), passwordHash]
                );
            } else if (existing[0].role === 'admin' && legacyDefaultHashes.includes(existing[0].password)) {
                const passwordHash = await bcrypt.hash(adminPassword, 10);
                await connection.query(
                    "UPDATE users SET password = ?, account_status = 'active' WHERE id = ?",
                    [passwordHash, existing[0].id]
                );
            } else if (existing[0].role !== 'admin') {
                throw new Error('ADMIN_USERNAME is already assigned to a non-admin account.');
            }
        }

        console.log('Database setup complete.');
    } catch (error) {
        console.error('Database setup failed:', error.message);
        throw error;
    } finally {
        if (connection) {
            await connection.end();
        }
    }
}

module.exports = initializeDatabase;
