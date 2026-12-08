# Auto Bill Generator

Auto Bill Generator is a web app for small businesses to manage products, stock, staff, and customer bills in one place. Employees create orders from the available stock, and the app calculates GST, updates inventory, and generates a printable bill.

## What the app does

- Lets managers register, create a business profile, and manage its employees and inventory accounts.
- Stores business details used on bills, including the business name, address, contact details, GST number, logo, and stamp.
- Lets managers and inventory staff add, update, and remove products, set prices and GST rates, and track stock.
- Lets employees create customer orders. The app checks stock, calculates item totals and GST, reduces stock, and generates a bill with business and employee details.
- Lets managers and admins review orders, cancel orders, restore the cancelled order's stock, and view sales, employee, and popular-product reports.
- Uses role-based accounts for admins, managers, employees, and inventory staff, with MySQL-backed data and sessions.

The app is built with Node.js, Express, EJS, and MySQL.

## Run locally

1. Copy `.env.example` to `.env` and set your MySQL connection details.
2. Set `ADMIN_USERNAME` and a unique `ADMIN_PASSWORD` (at least 8 characters) if you need an admin account.
3. Run `npm install`, then `npm start`.

The database and application tables are initialized on startup. The database user needs permission to create the configured database and its tables. Manager accounts can also register from the public signup page.

## Production

- Set `NODE_ENV=production`, `SESSION_SECRET` to at least 32 bytes of cryptographically random data, and all database variables through the deployment platform's secret manager. Generate a secret with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
- Serve the app behind HTTPS and a trusted reverse proxy. Secure, HTTP-only, same-site session cookies are enabled in production.
- Use a dedicated least-privilege MySQL account, take regular database backups, and monitor startup/application logs.
- Do not commit `.env`. The legacy seeded admin credentials are no longer created; existing accounts using known legacy password hashes are disabled during startup.

## Deploy to Vercel

This project is prepared to run as a Vercel Express Function. Connect the repository to Vercel and set these environment variables in the project settings for each deployment environment:

- `NODE_ENV=production`
- `SESSION_SECRET` (at least 32 random bytes; generate one with the command above)
- `DB_HOST`, `DB_USER`, `DB_PASSWORD`, and `DB_NAME`
- Optionally, `ADMIN_USERNAME` and `ADMIN_PASSWORD` to provision the first admin account

Use a managed MySQL database that accepts connections from Vercel. The configured database account needs permission to create the database and tables and to apply the app's startup migrations. The schema is initialized lazily on the first request to each warm function instance. `public/` assets are served by Vercel; views and `queries.sql` are included in the function bundle.

Vercel's function filesystem is read-only. For business logos and stamps, host the image elsewhere and enter its HTTPS URL in the business settings; local image file uploads remain available when running the app on a writable server.
