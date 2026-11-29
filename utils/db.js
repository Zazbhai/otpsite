const mongoose = require("mongoose");
const { Sequelize } = require("sequelize");
require("dotenv").config();

const DB_TYPE = (process.env.DB_TYPE || "mongodb").toLowerCase().trim();
process.env.DB_TYPE = DB_TYPE;

let sequelize;
if (DB_TYPE === "mysql") {
  sequelize = new Sequelize(
    process.env.DB_NAME || "zaz",
    process.env.DB_USER || "root",
    process.env.DB_PASS || "",
    {
      host: process.env.DB_HOST || "localhost",
      port: process.env.DB_PORT || 3306,
      dialect: "mysql",
      logging: false,
      pool: {
        max: 25,
        min: 2,
        idle: 10000,
        evict: 5000,
        acquire: 30000
      }
    }
  );
}

const connectDB = async () => {
  log(`🔌 Attempting to connect to database (Type: ${DB_TYPE})...`);
  if (DB_TYPE === "mysql") {

    try {
      await sequelize.authenticate();
      log("✅ MySQL connected via Sequelize");
      
      // Load all models to Ensure they are defined before sync
      require("../models/User");
      require("../models/UserWebhook");
      require("../models/Order");
      require("../models/Service");
      require("../models/Server");
      require("../models/Country");
      require("../models/Transaction");
      require("../models/ProviderWebhookCallback");
      require("../models/ProviderPollFailure");
      require("../models/ProviderApiFailure");
      require("../models/Setting");
      require("../models/PromoCode");
      require("../models/ReadymadeAccount");
      require("../models/AccountCategory");
      
      // Initialize Associations
      Object.keys(sequelize.models).forEach(modelName => {
        if (sequelize.models[modelName].associate) {
          sequelize.models[modelName].associate(sequelize.models);
        }
      });

      await require("./walletSchema").ensureReferenceSchema(sequelize);
      await sequelize.sync({ alter: false });
      // Existing MySQL deployments use alter:false; add the two mapping
      // columns explicitly and let sync create the durable callback inbox.
      const ordersTable = await sequelize.getQueryInterface().describeTable("Orders");
      if (!ordersTable.provider_order_id) await sequelize.getQueryInterface().addColumn("Orders", "provider_order_id", {
        type: require("sequelize").DataTypes.STRING, allowNull: false, defaultValue: "",
      });
      if (!ordersTable.server_id) await sequelize.getQueryInterface().addColumn("Orders", "server_id", {
        type: require("sequelize").DataTypes.STRING, allowNull: false, defaultValue: "",
      });
      await require("../models/ProviderWebhookCallback").sync();
      await require("../models/ProviderPollFailure").sync();
      await require("../models/ProviderApiFailure").sync();
      await require("./apiQueryIndexes").ensureApiQueryIndexes({ DB_TYPE, sequelize });
      await require("./walletSchema").ensureWalletSchema(sequelize);
      await require("./walletSchema").ensureRebuySchema(sequelize);
      await require("./walletSchema").ensureOtpEventSchema(sequelize);
      await require("./walletSchema").ensurePollingLeaseSchema(sequelize);

      log("✅ MySQL Models synchronized");
    } catch (err) {
      log("❌ MySQL connection error: " + err.message);
      throw err; // Re-throw to prevent server from starting without DB
    }
  } else {
    const MONGO_URI = process.env.MONGO_URI || "mongodb://localhost:27017/RapidOTP";
    mongoose.set("strictQuery", false);

    try {
      await mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 5000 });
      await require("./apiQueryIndexes").ensureApiQueryIndexes({ DB_TYPE, models: {
        User: require("../models/User"), Order: require("../models/Order"), Service: require("../models/Service"),
      } });
      log("✅ MongoDB connected");
    } catch (err) {
      log("❌ MongoDB connection error: " + err.message);
      throw err; // Re-throw
    }
  }
};

const applyMongooseShims = (model) => {
  if (DB_TYPE !== "mysql") return model;

  const translateQuery = (query) => {
    if (!query) return {};
    const { Op } = require("sequelize");
    const where = query.where ? { ...query.where } : { ...query };
    
    // Map of MongoDB operators to Sequelize Operators
    const operatorMap = {
      "$or": Op.or,
      "$and": Op.and,
      "$in": Op.in,
      "$nin": Op.notIn,
      "$gt": Op.gt,
      "$gte": Op.gte,
      "$lt": Op.lt,
      "$lte": Op.lte,
      "$ne": Op.ne,
      "$regex": Op.regexp
    };

    const processObject = (obj) => {
      const newObj = {};
      for (let key in obj) {
        let val = obj[key];
        // Map _id to id for MySQL compatibility, including table-prefixed instances
        if (key === '_id') key = 'id';
        if (key.endsWith('._id')) key = key.replace('._id', '.id');
        if (operatorMap[key]) {
          if (Array.isArray(val)) {
            newObj[operatorMap[key]] = val.map(v => processObject(v));
          } else {
            newObj[operatorMap[key]] = processObject(val);
          }
          continue;
        }

        // Handle value-level operators (e.g., price: { $gte: 10 })
        if (val && typeof val === 'object' && !Array.isArray(val)) {
          const innerObj = {};
          let hasOp = false;
          for (const vKey in val) {
            if (operatorMap[vKey]) {
              let actualVal = val[vKey];
              // Convert JS RegExp to string for SQL Compatibility
              if (vKey === "$regex" && actualVal instanceof RegExp) actualVal = actualVal.source;
              innerObj[operatorMap[vKey]] = actualVal;
              hasOp = true;
            } else if (vKey !== "$options") {
              innerObj[vKey] = val[vKey];
            }
          }
          newObj[key] = hasOp ? innerObj : val;
        } else {
          newObj[key] = val;
        }
      }
      return newObj;
    };

    return processObject(where);
  };

  // Save original methods to avoid infinite recursion
  const originalFindOne = model.findOne.bind(model);
  const originalFindAll = model.findAll.bind(model);
  const originalCount   = model.count.bind(model);
  const originalDestroy = model.destroy.bind(model);

  class Query {
    constructor(m, where, options = {}) {
      this.m = m;
      this.where = where;
      this.options = options;
    }
    select(fields) {
      if (typeof fields === 'string') {
        const parts = fields.split(' ');
        const include = [], exclude = [];
        parts.forEach(p => {
          if (!p) return;
          let field = p;
          if (p === '_id') field = 'id';
          else if (p === '-_id') field = '-id';

          if (field.startsWith('-')) exclude.push(field.slice(1));
          else include.push(field);
        });
        if (include.length > 0) this.options.attributes = include;
        else if (exclude.length > 0) this.options.attributes = { exclude };
      }
      return this;
    }
    sort(sort) {
      let order = [];
      if (typeof sort === 'string') {
        const parts = sort.split(' ');
        parts.forEach(p => {
          if (!p) return;
          let field = p === '_id' ? 'id' : p;
          order.push([field.replace(/^-/, ''), field.startsWith('-') ? 'DESC' : 'ASC']);
        });
      } else if (typeof sort === 'object') {
        for (const k in sort) order.push([k === '_id' ? 'id' : k, sort[k] === -1 ? 'DESC' : 'ASC']);
      }
      this.options.order = order;
      return this;
    }
    skip(n) { this.options.offset = parseInt(n); return this; }
    limit(n) { this.options.limit = parseInt(n); return this; }
    
    populate(params) {
      if (!this.options.include) this.options.include = [];
      
      const processPopulate = (item) => {
        const p = typeof item === 'string' ? { path: item } : item;
        const mappings = { 'server_id': 'server', 'country_id': 'country', 'category_id': 'category' };
        const realPath = mappings[p.path] || p.path;
        const includeObj = { association: realPath };
        if (p.select) {
          includeObj.attributes = p.select.split(' ').map(f => f === '_id' ? 'id' : f);
        }
        if (p.populate) {
          includeObj.include = Array.isArray(p.populate) 
            ? p.populate.map(nested => processPopulate(nested))
            : [processPopulate(p.populate)];
        }
        return includeObj;
      };

      if (Array.isArray(params)) {
        params.forEach(p => this.options.include.push(processPopulate(p)));
      } else {
        this.options.include.push(processPopulate(params));
      }
      return this;
    }
    
    lean() { this.options.raw = true; return this; }
    
    async then(resolve, reject) {
      try {
        if (this.options.forceNull) return resolve(null);
        const finalOptions = { where: { ...this.where }, transaction: this.options.transaction };
        if (this.options.lock !== undefined) finalOptions.lock = this.options.lock;
        if (this.options.attributes) finalOptions.attributes = this.options.attributes;
        if (this.options.order) finalOptions.order = this.options.order;
        if (this.options.offset) finalOptions.offset = this.options.offset;
        if (this.options.limit) finalOptions.limit = this.options.limit;
        if (this.options.raw !== undefined) finalOptions.raw = this.options.raw;
        if (this.options.include) finalOptions.include = this.options.include;
        
        const result = this.options.single ? await originalFindOne(finalOptions) : await originalFindAll(finalOptions);
        return resolve(result);
      } catch (err) {
        if (reject) return reject(err);
        throw err;
      }
    }
  }

  model.findById = (id, projection, options) => {
    let finalOpts = {};
    if (options && typeof options === 'object') {
      finalOpts = { ...options };
    } else if (projection && typeof projection === 'object' && !options) {
      finalOpts = { ...projection };
    }

    if (id === undefined || id === null || id === "undefined" || id === "") {
        return new Query(model, { id: null }, { ...finalOpts, single: true, forceNull: true });
    }
    const where = { [model.primaryKeyAttribute || 'id']: id };
    return new Query(model, where, { ...finalOpts, single: true });
  };
  
  model.findOne = (query, projection, options) => {
    let finalOpts = {};
    if (options && typeof options === 'object') {
      finalOpts = { ...options };
    } else if (projection && typeof projection === 'object' && !options) {
      finalOpts = { ...projection };
    }

    if (query?.where) {
      const { where: ignoredWhere, ...embeddedOptions } = query;
      finalOpts = { ...embeddedOptions, ...finalOpts };
    }
    const q = query && query.where ? query.where : query;
    if (!q || (typeof q === 'object' && Object.values(q).every(v => v === undefined))) {
       return new Query(model, { id: null }, { ...finalOpts, single: true, forceNull: true });
    }
    const where = translateQuery(q);
    return new Query(model, where, { ...finalOpts, single: true });
  };

  model.find = (query, projection, options) => {
    let finalOpts = {};
    if (options && typeof options === 'object') {
      finalOpts = { ...options };
    } else if (projection && typeof projection === 'object' && !options) {
      finalOpts = { ...projection };
    }

    const where = translateQuery(query);
    return new Query(model, where, finalOpts);
  };

  model.findOneAndUpdate = async (query, update, options) => {
    // A read/modify/write is atomic only while the row remains locked. This
    // also protects callers which don't supply a transaction explicitly.
    if (!options?.transaction) {
      return model.sequelize.transaction(transaction =>
        model.findOneAndUpdate(query, update, { ...options, transaction }));
    }
    const where = translateQuery(query);
    const findOptions = { where, transaction: options?.transaction };
    if (options?.transaction) {
      findOptions.lock = options.transaction.LOCK?.UPDATE || true;
    }
    const record = await originalFindOne(findOptions);
    if (!record) {
      if (options?.upsert) return model.create({ ...where, ...update }, { transaction: options?.transaction });
      return null;
    }
    const previous = options?.new === false ? model.build(record.get({ plain: true }), { isNewRecord: false }) : null;

    // Extract updates
    let finalUpdate = { ...update };
    
    // Handle Mongoose-style $inc
    if (update.$inc) {
      const incs = update.$inc;
      for (const key in incs) {
        const val = Number(incs[key]);
        if (!Number.isFinite(val)) throw new Error("Invalid increment");
        const current = Number(record[key] || 0);
        if (!Number.isFinite(current)) throw new Error("Invalid stored numeric value");
        finalUpdate[key] = require("./money").money(current + val);
      }
      delete finalUpdate.$inc;
    }

    // Handle Mongoose-style $set
    if (update.$set) {
      const sets = update.$set;
      delete finalUpdate.$set;
      finalUpdate = { ...finalUpdate, ...sets };
    }

    await record.update(finalUpdate, { transaction: options?.transaction });
    return previous || record;
  };

  model.findByIdAndUpdate = (id, update, options) => {
    return model.findOneAndUpdate({ [model.primaryKeyAttribute || 'id']: id }, update, options);
  };

  model.findByIdAndDelete = (id, options) => {
    const where = { [model.primaryKeyAttribute || 'id']: id };
    return originalDestroy({ where, transaction: options?.transaction });
  };
  
  model.findByIdAndRemove = model.findByIdAndDelete;

  model.deleteMany = (query, options) => {
    const where = translateQuery(query);
    return originalDestroy({ where, transaction: options?.transaction });
  };

  model.countDocuments = (query, options) => {
    const where = translateQuery(query);
    return originalCount({ where, transaction: options?.transaction });
  };
  
  model.count = model.countDocuments;

  model.updateOne = async (query, update, options) => {
    return model.findOneAndUpdate(query, update, options);
  };
  
  model.bulkWrite = async (operations) => {
    const results = [];
    for (const op of operations) {
      if (op.updateOne) {
        const { filter, update, upsert } = op.updateOne;
        const res = await model.findOneAndUpdate(filter, update, { upsert });
        results.push(res);
      }
    }
    return results;
  };
  
  model.insertMany = (docs, options) => {
    return model.bulkCreate(docs, { transaction: options?.transaction });
  };
  
  // Instance method shims
  if (model.prototype) {
    const originalToJSON = model.prototype.toJSON;
    const shimmedToJSON = function() {
        // Use plain: true but then we MUST manually re-apply getters for JSON-stored fields
        const data = originalToJSON.call(this);
        
        // Ensure associations are also mapped to legacy names
        if (this.server !== undefined) {
           data.server_id = data.server || data.server_id;
        }
        if (this.country !== undefined) data.country_id = data.country || data.country_id;
        if (this.category !== undefined) data.category_id = data.category || data.category_id;
        
        // Final sanity check for server_id
        if (data.server && !data.server_id) data.server_id = data.server;
        
        // Debug for auto-added services issue
        if (data.service_code && (!data.server_id || !data.country_code)) {
           console.log(`[DEBUG] Serialization Issue for ${data.name}: server_id=${data.server_id}, country_code=${data.country_code}`);
        }

        if (this.id && !data._id) data._id = String(this.id);
        
        // Re-apply getters for TEXT columns that are JSON (like all_otps)
        // This is safe because getters like 'all_otps' handle string-to-array conversion
        for (const key in this.constructor.rawAttributes) {
           const attr = this.constructor.rawAttributes[key];
           if (attr.get) {
              data[key] = this.get(key);
           }
        }

        return data;
    };
    model.prototype.toObject = shimmedToJSON;
    model.prototype.toJSON = shimmedToJSON;
  }
  
  return model;
};

/**
 * A database-agnostic transaction wrapper.
 * Handles Sequelize transactions for MySQL and Mongoose sessions for MongoDB.
 */
const withTransaction = async (callback) => {
  if (DB_TYPE === "mysql") {
    for (let attempt = 0; ; attempt++) {
      try { return await sequelize.transaction(t => callback(t)); }
      catch (err) {
        const code = err.original?.code || err.parent?.code;
        if (attempt >= 2 || !["ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT"].includes(code)) throw err;
        await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
      }
    }
  } else {
    const mongoose = require("mongoose");
    return require("./mongoTransaction").runMongoTransaction(() => mongoose.startSession(), callback);
  }
};

// Global Logger Redirection for cPanel/Linux debugging
const fs = require("fs");
const path = require("path");
const logFile = path.join(__dirname, "../app.log");
const appendLog = require("./batchedLog").createBatchedLog((batch, done) => fs.appendFile(logFile, batch, done));

const originalConsoleLog = console.log.bind(console);
const originalConsoleError = console.error.bind(console);
const originalConsoleWarn = console.warn.bind(console);

const logToFile = (msg, isError = false) => {
    const timestamp = new Date().toISOString();
    const prefix = isError ? "[ERROR]" : "[INFO]";
    const line = `[${timestamp}] ${prefix} ${msg}\n`;
    appendLog(line);
};

// Overwrite global console methods
console.log = (...args) => {
    const msg = args.map(arg => typeof arg === 'object' ? JSON.stringify(arg, null, 2) : arg).join(' ');
    logToFile(msg);
    originalConsoleLog(...args);
};

console.error = (...args) => {
    const msg = args.map(arg => typeof arg === 'object' ? JSON.stringify(arg, null, 2) : arg).join(' ');
    logToFile(msg, true);
    originalConsoleError(...args);
};

console.warn = (...args) => {
    const msg = args.map(arg => typeof arg === 'object' ? JSON.stringify(arg, null, 2) : arg).join(' ');
    logToFile(msg, true);
    originalConsoleWarn(...args);
};

const log = (msg) => console.log(msg);

module.exports = { connectDB, sequelize, DB_TYPE, applyMongooseShims, withTransaction, log };
