const mysql = require('mysql2');
require('dotenv').config();

// Create the connection pool (sized for high concurrency)
const poolLimit = Math.max(10, Math.min(200, Number(process.env.DB_POOL_LIMIT) || 50));
const pool = mysql.createPool({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME || 'bill_generator_db',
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