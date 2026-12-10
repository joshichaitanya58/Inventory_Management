const mysql = require('mysql2');
require('dotenv').config();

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

// Create the connection pool (bounded per serverless instance on Vercel, higher for dedicated servers)
const defaultLimit = process.env.VERCEL ? 10 : 50;
const poolLimit = Math.max(5, Math.min(200, Number(process.env.DB_POOL_LIMIT) || defaultLimit));
const pool = mysql.createPool({
    host: process.env.DB_HOST,
    port: getDbPort(),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME || 'bill_generator_db',
    ssl: getSslConfig(),
    waitForConnections: true,
    connectionLimit: poolLimit,
    queueLimit: 0,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,
    connectTimeout: 10000
});

// Convert pool to use promises (so we can use async/await)
const promisePool = pool.promise();

// Test the connection after database initialization
promisePool.testConnection = async () => {
    const connection = await promisePool.getConnection();
    connection.release();
};

module.exports = promisePool;
