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

# Hostile
head -c 60000 h264-aac.mp4 > truncated.mp4
head -c 4096 /dev/urandom > garbage.bin
: > empty.bin
ls -la
