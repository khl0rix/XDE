"""Check alpha masks and render an application icon review sheet."""
from pathlib import Path
import json,sys,cairo
root=Path(sys.argv[1] if len(sys.argv)>1 else 'build/icons27')
index=json.loads((root/'index.json').read_text())
def load(path):
    return cairo.ImageSurface.create_from_png(str(path))
def alpha(image):
    assert image.get_width()==image.get_height()==256
    return bytes(image.get_data())[3::4]
mask=alpha(load(root/'xde-fallback.png'))
assert mask[0]==0 and mask[128*256+128]==255
cols=6
rows=(len(index)+cols-1)//cols
sheet=cairo.ImageSurface(cairo.FORMAT_RGB24,cols*150,rows*136)
c=cairo.Context(sheet)
c.set_source_rgb(.13,.15,.19);c.paint()
for i,(app,filename) in enumerate(index.items()):
    src=load(root/filename)
    assert alpha(src)==mask,app
    assert (root/'by-id'/app).resolve()==(root/filename).resolve()
    x,y=i%cols*150,i//cols*136
    c.save(); c.translate(x+25,y+4); c.scale(100/256,100/256)
    c.set_source_surface(src);c.get_source().set_filter(cairo.FILTER_BEST);c.paint();c.restore()
    name=app.removesuffix('.desktop').split('.')[-1][:19]
    c.set_source_rgb(.93,.94,.98);c.set_font_size(12)
    c.move_to(x+75-c.text_extents(name).width/2,y+119);c.show_text(name)
sheet.write_to_png(str(root/'review.png'))
print('Identical masks:',len(index),'icons,',sum(a>=128 for a in mask),'pixels')
