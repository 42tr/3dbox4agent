import hashlib
import importlib.util
import io
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('data_backup',Path(__file__).resolve().parents[1]/'scripts/data-backup.py')
backup=importlib.util.module_from_spec(spec);spec.loader.exec_module(backup)

class BackupTests(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup);self.root=Path(self.tmp.name);self.data=self.root/'data';self.data.mkdir();self.env=self.root/'env';self.env.write_text('PRIVATE_TEST_VALUE=do-not-print\n');self.archive=self.root/'backup.tar.gz'
  (self.data/'empty').mkdir();(self.data/'operator.token').write_text('private-test-token');(self.data/'scene/blobs').mkdir(parents=True);blob=b'complete-model';key=hashlib.sha256(blob).hexdigest();(self.data/'scene/blobs'/f'{key}.glb').write_bytes(blob)
  db=sqlite3.connect(self.data/'scene/scenes.sqlite3');db.execute('CREATE TABLE assets(digest TEXT PRIMARY KEY)');db.execute('INSERT INTO assets VALUES(?)',(key,));db.commit();db.close()
 def test_roundtrip_checks_databases_models_secrets_empty_directories_and_preserves_old_destinations(self):
  result=backup.backup(self.data,self.env,self.archive);self.assertEqual(result['models'],1);self.assertEqual(self.archive.stat().st_mode&0o777,0o600)
  with self.assertRaises(ValueError):backup.backup(self.data,self.env,self.archive)
  target=self.root/'restored';target.mkdir();(target/'original').write_text('retained');env=self.root/'restored.env';env.write_text('original-config');stage=self.root/'stage';stage.mkdir();manifest,checks=backup.unpack_verified(self.archive,stage);self.assertEqual(checks,{'databases':1,'models':1});result=backup.restore_staged(stage,target,env);self.assertEqual((target/'operator.token').read_text(),'private-test-token');self.assertTrue((target/'empty').is_dir());self.assertEqual(env.read_text(),self.env.read_text());self.assertEqual((Path(result['previousData'])/'original').read_text(),'retained');self.assertEqual(Path(result['previousEnvironment']).read_text(),'original-config')
 def rewrite(self,alter):
  output=self.root/'bad.tar.gz'
  with tarfile.open(self.archive) as source,tarfile.open(output,'w:gz') as dest:
   for member in source:
    data=source.extractfile(member).read();data=alter(member.name,data);member.size=len(data);dest.addfile(member,io.BytesIO(data))
  return output
 def test_corruption_path_traversal_symlink_and_missing_model_are_rejected_before_install(self):
  backup.backup(self.data,self.env,self.archive);bad=self.rewrite(lambda name,data:b'corrupt' if name=='data/operator.token' else data)
  stage=self.root/'stage';stage.mkdir()
  with self.assertRaises(ValueError):backup.unpack_verified(bad,stage)
  self.assertEqual((self.data/'operator.token').read_text(),'private-test-token')
  for name,kind in [('../escaped',tarfile.REGTYPE),('data/link',tarfile.SYMTYPE)]:
   archive=self.root/'malicious.tar.gz'
   with tarfile.open(archive,'w:gz') as dest:
    member=tarfile.TarInfo(name);member.type=kind;member.linkname='/tmp/invalid';dest.addfile(member,io.BytesIO(b''))
   with self.assertRaises(ValueError):backup.unpack_verified(archive,stage)
  next((self.data/'scene/blobs').iterdir()).unlink()
  with self.assertRaises(ValueError):backup.backup(self.data,self.env,self.root/'missing-model.tar.gz')
 def test_cli_verify_never_changes_live_directory_and_offline_restore_verifies_first(self):
  script=str(Path(backup.__file__));subprocess.run([sys.executable,script,'backup',str(self.archive),'--offline','--data-dir',str(self.data),'--env-file',str(self.env)],check=True,capture_output=True)
  before=(self.data/'operator.token').read_bytes();result=subprocess.run([sys.executable,script,'verify',str(self.archive),'--data-dir',str(self.data),'--env-file',str(self.env)],check=True,capture_output=True,text=True);self.assertTrue(json.loads(result.stdout)['verified']);self.assertNotIn('do-not-print',result.stdout);self.assertEqual((self.data/'operator.token').read_bytes(),before)
  bad=self.rewrite(lambda name,data:b'invalid' if name=='data/operator.token' else data);result=subprocess.run([sys.executable,script,'restore',str(bad),'--offline','--data-dir',str(self.data),'--env-file',str(self.env)],capture_output=True);self.assertNotEqual(result.returncode,0);self.assertEqual((self.data/'operator.token').read_bytes(),before)
 def test_sqlite_wal_contents_are_included_and_invalid_database_is_rejected(self):
  db=sqlite3.connect(self.data/'live.sqlite3');db.execute('PRAGMA journal_mode=WAL');db.execute('CREATE TABLE values_in_wal(value TEXT)');db.execute("INSERT INTO values_in_wal VALUES('persisted')");db.commit()
  try:backup.backup(self.data,self.env,self.archive)
  finally:db.close()
  stage=self.root/'wal-stage';stage.mkdir();backup.unpack_verified(self.archive,stage);db=sqlite3.connect(stage/'data/live.sqlite3');self.assertEqual(db.execute('SELECT value FROM values_in_wal').fetchone()[0],'persisted');db.close()
  (self.data/'invalid.sqlite3').write_bytes(b'invalid database')
  with self.assertRaises(sqlite3.Error):backup.backup(self.data,self.env,self.root/'invalid.tar.gz')

 def test_container_is_restarted_after_snapshot_failure_and_wrong_mount_is_rejected(self):
  events=[];state={'Running':True,'Health':{'Status':'healthy'}}
  def docker(*args):
   events.append(args[0])
   if args[0]=='inspect':return json.dumps([{'State':state,'Mounts':[{'Source':str(self.data),'Destination':'/var/lib/3dbox'}]}])
   if args[0]=='stop':state['Running']=False
   if args[0]=='start':state['Running']=True
   return ''
  with patch.object(backup,'docker',side_effect=docker):
   with self.assertRaisesRegex(ValueError,'simulated'):
    with backup.stopped_container('test',self.data,False):
     self.assertFalse(state['Running']);raise ValueError('simulated snapshot failure')
   self.assertTrue(state['Running']);self.assertIn('stop',events);self.assertIn('start',events)
   events.clear()
   with self.assertRaisesRegex(ValueError,'mount'):
    with backup.stopped_container('test',self.root/'other-data',False):pass
   self.assertNotIn('stop',events)
 def test_install_failure_rolls_back_data_and_configuration(self):
  backup.backup(self.data,self.env,self.archive);stage=self.root/'stage';stage.mkdir();backup.unpack_verified(self.archive,stage);target=self.root/'restored';target.mkdir();(target/'original').write_text('retained');env=self.root/'restored.env';env.write_text('original-config');original=Path.rename
  def rename(source,dest):
   if source==stage/'config/standalone.env':raise OSError('simulated install failure')
   return original(source,dest)
  with patch.object(Path,'rename',rename):
   with self.assertRaisesRegex(OSError,'install failure'):backup.restore_staged(stage,target,env)
  self.assertEqual((target/'original').read_text(),'retained');self.assertEqual(env.read_text(),'original-config')

if __name__=='__main__':unittest.main()
