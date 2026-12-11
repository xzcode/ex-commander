const fs = require('fs');
const database = db.getSiblingDB('remote_commander');
database.createUser({
  user: 'commander',
  pwd: fs.readFileSync('/run/secrets/mongo_app_password', 'utf8').trim(),
  roles: [{ role: 'readWrite', db: 'remote_commander' }]
});
