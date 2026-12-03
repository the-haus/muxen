/**
 * A real render plan from an editor's compiler (Festimap's @festimap/edit,
 * `compile(reelTransitions())`, LUT paths bound to `{looks/<id>.cube}`), frozen
 * as a fixed graph string: three items (a 2× clip with a blended LUT, a Ken
 * Burns photo, a turned, graded, slowed clip), a fade and a dip to black, two
 * full-frame overlays shown for part of the time. 1080×1920, 30 fps, 8.8 s.
 *
 * Its executor's contract: input i is read from startMs to endMs (input-side
 * seek), photos are looped at 30 fps, overlays are single pictures.
 */
export const editPlan = {
  graph: "[0:v]trim=duration=6,setpts=PTS-STARTPTS,scale=1920:1080,crop=608:1080:656:0,scale=1080:1920,setsar=1,setpts=PTS/2,fps=30,tpad=stop_mode=clone:stop_duration=3,trim=duration=3,setpts=PTS-STARTPTS,format=gbrp,split[i0a0][i0b0];[i0b0]lut3d=file={looks/afterglow.cube}:interp=tetrahedral[i0l0];[i0l0][i0a0]blend=all_mode=normal:all_opacity=0.7,format=yuv420p,settb=AVTB[v0];[0:a]atrim=duration=6,asetpts=PTS-STARTPTS,atempo=2,volume=0.8,aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,apad,atrim=duration=3[a0];[1:v]trim=duration=2.5,setpts=PTS-STARTPTS,scale=3024:4032,crop=2268:4032:378:0,scale=2160:3840,zoompan=z='min(1+0.12*on/75,1.12)':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d=1:s=1080x1920:fps=30,setsar=1,fps=30,tpad=stop_mode=clone:stop_duration=2.5,trim=duration=2.5,setpts=PTS-STARTPTS,format=gbrp,lut3d=file={looks/neon.cube}:interp=tetrahedral,format=yuv420p,settb=AVTB[v1];anullsrc=r=48000:cl=stereo,atrim=duration=2.5,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a1];[2:v]trim=duration=2,setpts=PTS-STARTPTS,scale=1080:1920,hflip,rotate=a=0.139626:ow=1336:oh=2052:c=black,crop=582:1034:243:684,scale=1080:1920,setsar=1,setpts=PTS/0.5,fps=30,tpad=stop_mode=clone:stop_duration=4,trim=duration=4,setpts=PTS-STARTPTS,format=gbrp,colorchannelmixer=rr=0.76378:rg=0.21456:rb=0.02166:gr=0.06378:gg=0.91456:gb=0.02166:br=0.06378:bg=0.21456:bb=0.72166,lutrgb=r='st(0,clip(val/maxval*1.048,0,1));st(0,clip((ld(0)-0.5)*1.1+0.5+0.025,0,1));st(0,ld(0)+0.3*ld(0)*pow(1-ld(0),2));st(0,ld(0)+(-0.2)*pow(ld(0),2)*(1-ld(0)));st(0,ld(0)*0.9375+0.0625);clip(ld(0),0,1)*maxval':g='st(0,val/maxval);st(0,clip((ld(0)-0.5)*1.1+0.5+0.025,0,1));st(0,ld(0)+0.3*ld(0)*pow(1-ld(0),2));st(0,ld(0)+(-0.2)*pow(ld(0),2)*(1-ld(0)));st(0,ld(0)*0.9375+0.0625);clip(ld(0),0,1)*maxval':b='st(0,clip(val/maxval*0.952,0,1));st(0,clip((ld(0)-0.5)*1.1+0.5+0.025,0,1));st(0,ld(0)+0.3*ld(0)*pow(1-ld(0),2));st(0,ld(0)+(-0.2)*pow(ld(0),2)*(1-ld(0)));st(0,ld(0)*0.9375+0.0625);clip(ld(0),0,1)*maxval',vignette=angle=0.392699,format=yuv420p,unsharp=lx=5:ly=5:la=0.36:cx=5:cy=5:ca=0,noise=c0s=10:c0f=t+u,settb=AVTB[v2];anullsrc=r=48000:cl=stereo,atrim=duration=4,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a2];[v0][v1]xfade=transition=fade:duration=0.4:offset=2.6[vx1];[a0][a1]acrossfade=d=0.4:c1=tri:c2=tri[ax1];[vx1][v2]xfade=transition=fadeblack:duration=0.3:offset=4.8[vx2];[ax1][a2]acrossfade=d=0.3:c1=tri:c2=tri[ax2];[3:v]scale=1080:1920,format=rgba[ov0];[vx2][ov0]overlay=x=0:y=0:enable='between(t,0.5,3)':eof_action=repeat[vo0];[4:v]scale=1080:1920,format=rgba[ov1];[vo0][ov1]overlay=x=0:y=0:enable='between(t,4,6)':eof_action=repeat[vo1];[vo1]format=yuv420p[vout];[ax2]anull[aout]",
  durationMs: 8800,
  inputs: [
    { kind: "clip", startMs: 1000, endMs: 7000 },
    { kind: "photo", startMs: 0, endMs: 2500 },
    { kind: "clip", startMs: 500, endMs: 2500 },
    { kind: "overlay" },
    { kind: "overlay" },
  ],
  luts: ["afterglow", "neon"],
} as const;
