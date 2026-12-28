"""Fetch the XDE additions to Ubuntu Desktop from authenticated apt metadata."""
import hashlib
import pathlib
import shutil
import subprocess
import sys

out = pathlib.Path(sys.argv[1])
for package in ('bubblewrap', 'fonts-inter', 'dconf-cli'):
    version = subprocess.check_output(['apt-cache', 'policy', package], text=True).split('Candidate: ')[1].splitlines()[0]
    info = subprocess.check_output(['apt-cache', 'show', package+'='+version], text=True)
    fields = dict(line.split(': ',1) for line in info.splitlines() if ': ' in line)
    name = fields['Filename']
    target = out / pathlib.Path(name).name
    cached = pathlib.Path('/var/cache/apt/archives') / target.name
    local = pathlib.Path("build/deps") / target.name
    if local.exists() and hashlib.sha256(local.read_bytes()).hexdigest() == fields["SHA256"]:
        cached = local
    if cached.resolve() == target.resolve():
        pass
    elif cached.exists():
        shutil.copyfile(cached, target)
    else:
        subprocess.run(['curl', '-fsSL', '--max-time', '90', '--retry', '3', '-o', target, 'https://archive.ubuntu.com/ubuntu/'+name], check=True)
    if hashlib.sha256(target.read_bytes()).hexdigest() != fields['SHA256']:
        sys.exit('Invalid Ubuntu package: '+name)
