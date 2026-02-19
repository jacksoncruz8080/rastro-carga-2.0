import express from 'express';
import cors from 'cors';
import pkg from 'pg';
const { Pool, Client } = pkg;
import dotenv from 'dotenv';

dotenv.config();

const app = express();
const PORT = 3001;

const corsOptions = {
  origin: function(origin, callback) {
    const allowedOrigins = process.env.CORS_ORIGIN?.split(',') || ['http://localhost:3000', 'http://localhost:5173', 'http://localhost:3002'];
    
    if (!origin || allowedOrigins.includes(origin) || allowedOrigins.includes('*')) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true
};

app.use(cors(corsOptions));
app.use(express.json());

const dbConfig = {
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT) || 5432,
  database: process.env.DB_NAME || 'rastrocarga',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
};

async function createDatabaseIfNotExists() {
  const adminConfig = { ...dbConfig, database: 'postgres' };
  const adminPool = new Pool(adminConfig);
  
  try {
    const result = await adminPool.query(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      [dbConfig.database]
    );
    
    if (result.rows.length === 0) {
      await adminPool.query(`CREATE DATABASE ${dbConfig.database}`);
      console.log(`Database "${dbConfig.database}" created successfully`);
    }
  } catch (err) {
    console.log('Database check/create:', err.message);
  } finally {
    await adminPool.end();
  }
}

const pool = new Pool(dbConfig);

async function initTables() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS organizations (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      org_id INTEGER,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT DEFAULT 'CLIENTE',
      name TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS vehicles (
      id SERIAL PRIMARY KEY,
      org_id INTEGER,
      plate TEXT NOT NULL,
      model TEXT,
      pairing_code TEXT,
      paired_device_id TEXT,
      last_ping_at TIMESTAMP,
      last_lat REAL,
      last_lng REAL,
      status TEXT DEFAULT 'IDLE'
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS deliveries (
      id SERIAL PRIMARY KEY,
      org_id INTEGER,
      vehicle_id INTEGER,
      driver_id INTEGER,
      origin_address TEXT,
      dest_address TEXT,
      dest_lat REAL,
      dest_lng REAL,
      geofence_radius_m INTEGER DEFAULT 200,
      planned_polyline TEXT,
      status TEXT DEFAULT 'PENDENTE',
      share_token TEXT UNIQUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS tracking_sessions (
      id SERIAL PRIMARY KEY,
      delivery_id INTEGER,
      vehicle_id INTEGER,
      driver_id INTEGER,
      started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      ended_at TIMESTAMP,
      status TEXT DEFAULT 'ACTIVE'
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS location_pings (
      id SERIAL PRIMARY KEY,
      session_id INTEGER,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      speed REAL,
      accuracy REAL,
      heading REAL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_users_org ON users(org_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_deliveries_org ON deliveries(org_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_deliveries_token ON deliveries(share_token)`);
}

async function seedDefaultData() {
  const orgResult = await pool.query('SELECT id FROM organizations WHERE id = 1');
  if (orgResult.rows.length === 0) {
    await pool.query('INSERT INTO organizations (name) VALUES ($1)', ['Matriz']);
  }

  const userResult = await pool.query('SELECT id FROM users WHERE email = $1', ['admin@rastrocarga.com.br']);
  if (userResult.rows.length === 0) {
    await pool.query(
      'INSERT INTO users (email, password_hash, name, role, org_id) VALUES ($1, $2, $3, $4, $5)', ['admin@rastrocarga.com.br', 'admin123', 'Administrador', 'GESTOR', 1]
    );
    await pool.query(
      'INSERT INTO users (email, password_hash, name, role, org_id) VALUES ($1, $2, $3, $4, $5)', ['cliente@rastrocarga.com.br', 'cliente123', 'Cliente', 'CLIENTE', 1]
    );
    await pool.query(
      'INSERT INTO users (email, password_hash, name, role, org_id) VALUES ($1, $2, $3, $4, $5)', ['motorista@rastrocarga.com.br', 'motorista123', 'Motorista', 'MOTORISTA', 1]
    );
  }
}

const UserRole = {
  ADMIN_GLOBAL: 'ADMIN_GLOBAL',
  GESTOR: 'GESTOR',
  MOTORISTA: 'MOTORISTA',
  CLIENTE: 'CLIENTE',
};

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  try {
    const result = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    const user = result.rows[0];
    
    if (user && user.password_hash === password) {
      res.json({ 
        id: user.id, 
        name: user.name, 
        email: user.email, 
        org_name: 'Matriz', 
        role: user.role 
      });
    } else {
      res.status(401).json({ error: 'Invalid credentials' });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/register', async (req, res) => {
  const { email, password, name, role } = req.body;
  
  const validRoles = ['ADMIN_GLOBAL', 'GESTOR', 'MOTORISTA', 'CLIENTE'];
  const userRole = validRoles.includes(role) ? role : UserRole.CLIENTE;
  
  try {
    const result = await pool.query(
      'INSERT INTO users (email, password_hash, name, role, org_id) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [email, password, name, userRole, 1]
    );
    res.json(result.rows[0]);
  } catch (err) {
    const error = err;
    if (error.code === '23505') {
      res.status(400).json({ error: 'Email already exists' });
    } else {
      res.status(500).json({ error: error.message });
    }
  }
});

app.get('/api/users', async (req, res) => {
  try {
    const result = await pool.query('SELECT id, email, name, role, org_id, created_at FROM users ORDER BY created_at DESC');
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/users/:id', async (req, res) => {
  const { id } = req.params;
  const { name, role } = req.body;
  
  try {
    if (name && role) {
      await pool.query('UPDATE users SET name = $1, role = $2 WHERE id = $3', [name, role, id]);
    } else if (name) {
      await pool.query('UPDATE users SET name = $1 WHERE id = $2', [name, id]);
    } else if (role) {
      await pool.query('UPDATE users SET role = $1 WHERE id = $2', [role, id]);
    }
    
    const result = await pool.query('SELECT id, email, name, role, org_id, created_at FROM users WHERE id = $1', [id]);
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/users/:id', async (req, res) => {
  const { id } = req.params;
  
  try {
    await pool.query('DELETE FROM users WHERE id = $1', [id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/deliveries', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM deliveries ORDER BY created_at DESC');
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/deliveries', async (req, res) => {
  const { origin_address, dest_address, dest_lat, dest_lng, geofence_radius_m, status, share_token } = req.body;
  
  try {
    const result = await pool.query(`
      INSERT INTO deliveries (org_id, origin_address, dest_address, dest_lat, dest_lng, geofence_radius_m, status, share_token)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *
    `, [1, origin_address, dest_address, dest_lat, dest_lng, geofence_radius_m || 200, status || 'PENDENTE', share_token]);
    
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/deliveries/:id', async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  
  try {
    await pool.query('UPDATE deliveries SET status = $1 WHERE id = $2', [status, id]);
    const result = await pool.query('SELECT * FROM deliveries WHERE id = $1', [id]);
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/vehicles', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM vehicles');
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/vehicles', async (req, res) => {
  const { plate, model, pairing_code, status } = req.body;
  
  try {
    const result = await pool.query(
      'INSERT INTO vehicles (org_id, plate, model, pairing_code, status) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [1, plate, model, pairing_code, status || 'IDLE']
    );
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/track/:token', async (req, res) => {
  const { token } = req.params;
  
  try {
    const result = await pool.query('SELECT * FROM deliveries WHERE share_token = $1', [token]);
    if (result.rows.length > 0) {
      res.json(result.rows[0]);
    } else {
      res.status(404).json({ error: 'Delivery not found' });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function startServer() {
  try {
    await createDatabaseIfNotExists();
    await initTables();
    await seedDefaultData();
    
    app.listen(PORT, () => {
      console.log(`Server running on http://localhost:${PORT}`);
      console.log(`Database: PostgreSQL ${process.env.DB_HOST || 'localhost'}:${process.env.DB_PORT || 5432}/${process.env.DB_NAME || 'rastrocarga'}`);
    });
  } catch (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
}

startServer();
