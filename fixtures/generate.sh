#!/usr/bin/env bash
# Regenerates the test media with the ffmpeg CLI. The files are committed; this
# script documents exactly how each was made. Every file is small (< 1 MB).
set -euo pipefail
cd "$(dirname "$0")/media"
F="ffmpeg -hide_banner -loglevel error -y"
V="testsrc2=size=1280x720:rate=30"
A="sine=frequency=440:sample_rate=48000"

# Phones and the web
$F -f lavfi -i "$V:duration=5" -f lavfi -i "$A:duration=5" -c:v libx264 -preset veryfast -crf 30 -pix_fmt yuv420p -c:a aac -b:a 96k -movflags +faststart h264-aac.mp4
$F -f lavfi -i "$V:duration=5" -f lavfi -i "$A:duration=5" -c:v libx264 -preset veryfast -crf 30 -pix_fmt yuv420p -c:a aac -b:a 96k moov-at-end.mp4
$F -f lavfi -i "testsrc2=size=1920x1080:rate=30:duration=3" -f lavfi -i "$A:duration=3" -c:v hevc_videotoolbox -q:v 40 -tag:v hvc1 -c:a aac -display_rotation 90 -c:a aac iphone-hevc-rotated.mov 2>/dev/null \
  || $F -f lavfi -i "testsrc2=size=1920x1080:rate=30:duration=3" -f lavfi -i "$A:duration=3" -c:v libx265 -crf 34 -tag:v hvc1 -c:a aac iphone-hevc-rotated.mov
$F -display_rotation 90 -i iphone-hevc-rotated.mov -c copy -f mov rot.tmp.mov && mv rot.tmp.mov iphone-hevc-rotated.mov
$F -f lavfi -i "testsrc2=size=640x360:rate=25:duration=3" -f lavfi -i "$A:duration=3" -c:v libvpx-vp9 -b:v 300k -deadline realtime -cpu-used 8 -c:a libopus -b:a 64k vp9-opus.webm
$F -f lavfi -i "testsrc2=size=640x360:rate=24:duration=2" -c:v libsvtav1 -preset 12 -crf 45 av1.mp4
$F -f lavfi -i "testsrc2=size=1280x720:rate=30:duration=2" -c:v libx265 -crf 34 -pix_fmt yuv420p10le -x265-params "colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:log-level=error" -tag:v hvc1 hdr10-hevc.mp4
# An iPhone-like 4K clip: HEVC Main 10, HLG, BT.2020, 60 fps, AAC (hardware decoding).
$F -f lavfi -i "testsrc2=size=3840x2160:rate=60:duration=1,setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv" -f lavfi -i "$A:duration=1" -c:v libx265 -preset fast -crf 36 -pix_fmt yuv420p10le -profile:v main10 -x265-params "keyint=60:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc:log-level=error" -tag:v hvc1 -c:a aac -b:a 64k -movflags +faststart iphone-4k-hevc-hlg.mov
$F -f lavfi -i "testsrc2=size=853x481:rate=30:duration=2" -c:v libx264 -preset veryfast -crf 32 -pix_fmt yuv444p odd-size-444.mkv
$F -f lavfi -i "testsrc2=size=640x360:rate=30:duration=4,setpts='if(lt(N,30),PTS,PTS*2.5)'" -c:v libx264 -preset veryfast -crf 32 -fps_mode vfr vfr.mkv
$F -f lavfi -i "$V:duration=4" -f lavfi -i "sine=f=220:sample_rate=44100:duration=4" -f lavfi -i "sine=f=880:sample_rate=44100:duration=4" -map 0 -map 1 -map 2 -c:v libx264 -preset veryfast -crf 34 -c:a aac -b:a 64k -metadata:s:a:0 language=eng -metadata:s:a:1 language=nld -metadata title="Two audio tracks" two-audio.mkv

# Audio
$F -f lavfi -i "$A:duration=4" -c:a libmp3lame -b:a 128k -metadata artist="Fixture" -metadata title="Sine" sine.mp3
$F -f lavfi -i "aevalsrc=sin(440*2*PI*t)*0.5|sin(660*2*PI*t)*0.25:s=44100:d=3" -c:a pcm_s16le stereo.wav
$F -f lavfi -i "$A:duration=3" -c:a aac -b:a 96k voice.m4a
$F -f lavfi -i "$A:duration=3" -c:a libopus -b:a 48k voice.opus
$F -f lavfi -i "$A:duration=3" -c:a flac tone.flac
$F -f lavfi -i "aevalsrc=0.8*sin(440*2*PI*t)*between(t\,1\,2):s=48000:d=3" -c:a pcm_f32le burst.wav

# Pictures
$F -f lavfi -i "testsrc2=size=1600x1200:duration=1" -frames:v 1 -q:v 4 still.jpg
$F -f lavfi -i "testsrc2=size=400x300:duration=1" -frames:v 1 still.png
$F -f lavfi -i "testsrc2=size=320x240:rate=10:duration=1" -loop 0 anim.gif

# Edge cases: small, one concern each
# Audio layouts, rates and sample formats
$F -f lavfi -i "aevalsrc=0.5*sin(220*2*PI*t)|0.5*sin(330*2*PI*t)|0.5*sin(440*2*PI*t)|0.5*sin(55*2*PI*t)|0.5*sin(550*2*PI*t)|0.5*sin(660*2*PI*t):s=48000:d=1:c=5.1" -c:a aac -b:a 192k surround-51.m4a
$F -f lavfi -i "aevalsrc=0.3*sin(220*2*PI*t)|0.3*sin(330*2*PI*t)|0.3*sin(440*2*PI*t)|0.3*sin(55*2*PI*t)|0.3*sin(550*2*PI*t)|0.3*sin(660*2*PI*t)|0.3*sin(770*2*PI*t)|0.3*sin(880*2*PI*t):s=16000:d=0.5:c=7.1" -sample_fmt s16 -c:a flac surround-71.flac
$F -f lavfi -i "sine=f=440:sample_rate=8000:duration=1" -c:a pcm_u8 mono-u8-8k.wav
$F -f lavfi -i "sine=f=440:sample_rate=22050:duration=0.5" -c:a pcm_s32le mono-s32-22k.wav
$F -f lavfi -i "sine=f=440:sample_rate=96000:duration=0.1" -c:a pcm_f64le mono-dbl-96k.wav
# A/V sync: a white flash and a click together at t=1 s. In MPEG-TS (start_time 1.4 s), and with the audio starting 0.5 s after the video.
SYNC_V="color=black:size=160x90:rate=25:duration=2,drawbox=x=0:y=0:w=160:h=90:color=white:t=fill:enable='between(t,1,1.08)'"
SYNC_A="aevalsrc=0.9*sin(1000*2*PI*t)*between(t\,1\,1.08):s=48000:d=2"
$F -f lavfi -i "$SYNC_V" -f lavfi -i "$SYNC_A" -c:v libx264 -preset veryfast -crf 35 -g 25 -c:a aac -b:a 48k sync.ts
$F -f lavfi -i "$SYNC_V" -itsoffset 0.5 -f lavfi -i "aevalsrc=0.9*sin(1000*2*PI*t)*between(t\,0.5\,0.58):s=48000:d=1.5" -c:v libx264 -preset veryfast -crf 35 -g 25 -c:a aac -b:a 48k late-audio.mkv
# Rotation: a red box in the top-left corner of the stored picture, shown turned 90/180/270 degrees.
ROT_V="color=black:size=160x90:rate=10:duration=2,drawbox=x=0:y=0:w=40:h=30:color=red:t=fill"
for r in 90 180 270; do
  $F -f lavfi -i "$ROT_V" -c:v libx264 -preset veryfast -crf 35 rot.tmp.mp4
  $F -display_rotation $((360 - r)) -i rot.tmp.mp4 -c copy rotated-$r.mp4 && rm rot.tmp.mp4
done
# Video oddities
$F -f lavfi -i "testsrc2=size=160x90:rate=24:duration=1" -c:v libx264 -preset veryfast -crf 35 -pix_fmt yuv420p10le h264-10bit.mkv
$F -f lavfi -i "color=white:size=240x180:rate=10:duration=1" -vf "setsar=4/3" -c:v libx264 -preset veryfast -crf 35 anamorphic.mkv
$F -f lavfi -i "testsrc2=size=160x90:rate=240:duration=1" -c:v libx264 -preset veryfast -crf 38 fps240.mp4
$F -f lavfi -i "testsrc2=size=160x90:rate=25" -frames:v 1 -c:v libx264 -preset veryfast one-frame.mp4
$F -f lavfi -i "testsrc2=size=320x240:rate=25:duration=1" -vf "interlace" -c:v libx264 -preset veryfast -crf 35 -flags +ilme+ildct -x264-params tff=1 interlaced.mkv
$F -f lavfi -i "testsrc2=size=642x360:rate=10:duration=1,scale=641:359,setsar=1,format=yuv444p" -c:v libx264 -preset veryfast -crf 36 odd-641x359.mkv
# Audio with cover art
$F -f lavfi -i "testsrc2=size=64x64" -frames:v 1 cover.tmp.png
$F -f lavfi -i "sine=f=440:sample_rate=44100:duration=1" -i cover.tmp.png -map 0 -map 1 -c:a libmp3lame -b:a 64k -c:v mjpeg -disposition:v attached_pic -id3v2_version 3 -metadata title="Covered" cover.mp3 && rm cover.tmp.png
# Subtitles, chapters and tags: two cues, two chapters, a creation time
printf '1\n00:00:00,200 --> 00:00:00,900\nFirst cue\n\n2\n00:00:01,200 --> 00:00:01,800\nSecond cue\n' > subs.tmp.srt
printf ';FFMETADATA1\ntitle=Chaptered\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1000\ntitle=One\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=1000\nEND=2000\ntitle=Two\n' > chapters.tmp.txt
$F -f lavfi -i "testsrc2=size=160x90:rate=10:duration=2" -f lavfi -i "sine=f=440:sample_rate=48000:duration=2" -i subs.tmp.srt -i chapters.tmp.txt -map 0 -map 1 -map 2 -map_metadata 3 -map_chapters 3 -c:v libx264 -preset veryfast -crf 38 -c:a aac -b:a 32k -c:s mov_text -metadata:s:s:0 language=eng -metadata creation_time=2024-05-06T07:08:09Z subs.mp4
$F -i subs.mp4 -map 0:v -map 0:a -map 0:s -c:v copy -c:a libopus -b:a 24k -c:s srt subs.mkv
rm subs.tmp.srt chapters.tmp.txt
# The first keyframe comes late: an MPEG-TS cut mid-GOP (at a 188-byte packet boundary)
$F -f lavfi -i "testsrc2=size=160x90:rate=10:duration=3" -c:v libx264 -preset veryfast -crf 38 -g 10 -bf 0 key.tmp.ts
tail -c +$(( ( $(stat -f%z key.tmp.ts 2>/dev/null || stat -c%s key.tmp.ts) / 188 / 4 ) * 188 + 1 )) key.tmp.ts > late-keyframe.ts && rm key.tmp.ts

# Hostile
head -c 60000 h264-aac.mp4 > truncated.mp4
head -c 4096 /dev/urandom > garbage.bin
: > empty.bin
ls -la
