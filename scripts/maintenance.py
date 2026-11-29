#!/usr/bin/env python3
"""Read-only maintenance collection through an explicitly selected HDC device."""
import argparse,json,os,subprocess,time
from pathlib import Path
FILES=['dataplane-status.json','native-stats.json']+['runtime-journal.jsonl']+['runtime-journal.%d.jsonl'%i for i in range(1,16)]+['runtime-lifecycle.jsonl']+['runtime-lifecycle.%d.jsonl'%i for i in range(1,4)]+['error-journal.jsonl','error-journal.1.jsonl','error-journal.2.jsonl','error-journal.3.jsonl','system-exit-events.json','ui-feedback.json','background-keepalive.json','background-connection-guard.json','background-connection-intent.json','vpn-owner-binding.json','system-observation.json','connection-control.json','owner-terminal.json','probe-fetch.json']
FILES+=['notification-recovery-result.json']
BUNDLE='com.oscarwoltz.tongdao'
def main():
    p=argparse.ArgumentParser();p.add_argument('--target',required=True);p.add_argument('--output',type=Path,required=True);p.add_argument('--hdc',default='/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/toolchains/hdc');a=p.parse_args()
    a.output.mkdir(mode=0o700,parents=True,exist_ok=True)
    os.chmod(a.output,0o700)
    def run(*args):return subprocess.run([a.hdc,'-t',a.target,*args],capture_output=True,text=True,timeout=40)
    text=run('shell','bm','dump','-n',BUNDLE).stdout
    if '{' not in text:raise SystemExit('Device/bundle unavailable')
    info=json.loads(text[text.index('{'):]);summary={'collectedAt':int(time.time()*1000),'versionName':info.get('versionName'),'versionCode':info.get('versionCode'),'files':[],'missing':[]}
    # The sandbox prefix is the existing user's debug app; credentials/config are never requested.
    prefix='/data/app/el2/100/base/'+BUNDLE+'/haps/entry/files/'
    sandbox='/data/storage/el2/base/haps/entry/files/'
    def recv(name,dest):
        r=run('file','recv',prefix+name,str(dest))
        if r.returncode==0 and '[Fail]' not in r.stdout and dest.is_file():return True
        # Official debug-app access; succeeds only for an already-started,
        # debug-signed app. Never launch the app just to collect its logs.
        r=run('file','recv','-b',BUNDLE,sandbox+name,str(dest))
        return r.returncode==0 and '[Fail]' not in r.stdout and dest.is_file()
    for name in FILES:
        dest=a.output/name
        if recv(name,dest):os.chmod(dest,0o600);summary['files'].append(name)
        else:summary['missing'].append(name)
    listing=run('shell','ls','-1',prefix).stdout.splitlines()
    incidents=sorted(n for n in listing if n.startswith('incident-report-') and n.endswith('.json'))[-5:]
    for name in incidents:
        dest=a.output/name
        if recv(name,dest):os.chmod(dest,0o600);summary['files'].append(name)
    (a.output/'collection.json').write_text(json.dumps(summary,indent=2)+'\n');os.chmod(a.output/'collection.json',0o600);print(json.dumps(summary,indent=2))
if __name__=='__main__':main()
