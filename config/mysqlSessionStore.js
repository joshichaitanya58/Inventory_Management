const session = require('express-session');

class MySQLSessionStore extends session.Store {
    constructor(pool) {
        super();
        this.pool = pool;
        this.cleanupTimer = setInterval(() => {
            this.pool.query('DELETE FROM sessions WHERE expires <= ? LIMIT 1000', [Date.now()])
                .catch(error => console.error('Session cleanup failed:', error.message));
        }, 15 * 60 * 1000);
        this.cleanupTimer.unref();
    }

    get(sessionId, callback) {
        this.pool.query('SELECT data, expires FROM sessions WHERE sid = ?', [sessionId])
            .then(([rows]) => {
                if (!rows.length) return callback(null, null);
                if (Number(rows[0].expires) <= Date.now()) {
                    return this.destroy(sessionId, error => callback(error, null));
                }
                try {
                    callback(null, JSON.parse(rows[0].data));
                } catch (error) {
                    callback(error);
                }
            })
            .catch(callback);
    }

    set(sessionId, sessionData, callback) {
        const expiration = sessionData.cookie && sessionData.cookie.expires
            ? new Date(sessionData.cookie.expires).getTime()
            : Date.now() + 8 * 60 * 60 * 1000;
        this.pool.query(
            'INSERT INTO sessions (sid, expires, data) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE expires = VALUES(expires), data = VALUES(data)',
            [sessionId, expiration, JSON.stringify(sessionData)]
        ).then(() => callback && callback()).catch(error => callback && callback(error));
    }

    touch(sessionId, sessionData, callback) {
        const expiration = sessionData.cookie && sessionData.cookie.expires
            ? new Date(sessionData.cookie.expires).getTime()
            : Date.now() + 8 * 60 * 60 * 1000;
        this.pool.query('UPDATE sessions SET expires = ? WHERE sid = ?', [expiration, sessionId])
            .then(() => callback && callback()).catch(error => callback && callback(error));
    }

    destroy(sessionId, callback) {
        this.pool.query('DELETE FROM sessions WHERE sid = ?', [sessionId])
            .then(() => callback && callback()).catch(error => callback && callback(error));
    }
}

module.exports = MySQLSessionStore;
