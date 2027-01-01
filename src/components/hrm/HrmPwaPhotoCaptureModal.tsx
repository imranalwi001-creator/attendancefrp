import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, Image as ImageIcon, RefreshCw, X } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { compressImageFile } from '@/lib/imageCompressor';

interface HrmPwaPhotoCaptureModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  onCapture: (dataUrl: string) => void | Promise<void>;
}

/**
 * Kamera dalam aplikasi (in-app) untuk bukti foto formulir PWA.
 * Sengaja tidak memakai input capture agar aplikasi native kamera tidak
 * memindahkan PWA ke background (penyebab PWA reload dan kembali ke beranda).
 */
export const HrmPwaPhotoCaptureModal: React.FC<HrmPwaPhotoCaptureModalProps> = ({
  open,
  onOpenChange,
  title,
  description,
  onCapture,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);
  const fallbackCameraInputRef = useRef<HTMLInputElement | null>(null);
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [isStarting, setIsStarting] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);

  const stopStream = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => {
        track.enabled = false;
        track.stop();
      });
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  const startStream = useCallback(async (mode: 'environment' | 'user') => {
    stopStream();
    setCameraError(null);
    setIsStarting(true);
    try {
      if (!navigator?.mediaDevices?.getUserMedia) {
        throw new Error('Browser tidak mendukung kamera dalam aplikasi');
      }
      const constraintsList: MediaStreamConstraints[] = [
        { video: { facingMode: { ideal: mode }, width: { ideal: 1280 }, height: { ideal: 960 } }, audio: false },
        { video: { facingMode: { ideal: mode } }, audio: false },
        { video: { facingMode: mode }, audio: false },
        { video: true, audio: false },
      ];
      let stream: MediaStream | null = null;
      for (const constraints of constraintsList) {
        try {
          stream = await navigator.mediaDevices.getUserMedia(constraints);
          if (stream) break;
        } catch (_) {
          // Coba constraint fallback berikutnya
        }
      }
      if (!stream) throw new Error('Kamera tidak dapat diakses');
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => null);
      }
    } catch (err: any) {
      setCameraError(err?.message || 'Izin kamera belum aktif');
    } finally {
      setIsStarting(false);
    }
  }, [stopStream]);

  useEffect(() => {
    if (open) {
      setFacingMode('environment');
      startStream('environment');
    } else {
      stopStream();
      setCameraError(null);
    }
    return () => {
      stopStream();
    };
  }, [open, startStream, stopStream]);

  const emitResult = async (dataUrl: string) => {
    if (!dataUrl) return;
    await onCapture(dataUrl);
    onOpenChange(false);
  };

  const handleSnap = async () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) {
      setCameraError('Kamera belum siap. Tunggu sebentar lalu coba lagi.');
      return;
    }
    setIsProcessing(true);
    try {
      const maxW = 1280;
      const scale = Math.min(1, maxW / video.videoWidth);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas tidak tersedia');
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
      await emitResult(dataUrl);
    } catch (err: any) {
      setCameraError(err?.message || 'Gagal mengambil foto');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setIsProcessing(true);
    try {
      const compressed = await compressImageFile(file, 1280, 1280, 0.76);
      await emitResult(compressed);
    } catch (err: any) {
      setCameraError(err?.message || 'Gagal memproses gambar');
    } finally {
      setIsProcessing(false);
      if (e.target) e.target.value = '';
    }
  };

  const handleSwitchCamera = async () => {
    const next = facingMode === 'environment' ? 'user' : 'environment';
    setFacingMode(next);
    await startStream(next);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) stopStream(); onOpenChange(next); }}>
      <DialogContent className="max-w-sm rounded-3xl p-4">
        <DialogHeader>
          <DialogTitle className="text-sm font-bold flex items-center gap-2">
            <Camera className="w-4 h-4 text-emerald-600" />
            {title}
          </DialogTitle>
          {description && <DialogDescription className="text-[11px]">{description}</DialogDescription>}
        </DialogHeader>

        <div className="space-y-3">
          <div className="relative w-full aspect-[4/3] rounded-2xl overflow-hidden bg-slate-900 border border-slate-200 dark:border-slate-800">
            <video
              ref={videoRef}
              playsInline
              muted
              autoPlay
              className="w-full h-full object-cover"
            />
            {cameraError && (
              <div className="absolute inset-0 p-4 flex flex-col items-center justify-center text-center text-white bg-slate-900/90 gap-2">
                <X className="w-6 h-6 text-rose-400" />
                <p className="text-[11px] font-medium">{cameraError}</p>
                <p className="text-[10px] text-slate-300">
                  Izinkan akses kamera, atau gunakan pilihan galeri / kamera cadangan di bawah.
                </p>
              </div>
            )}
            {!cameraError && isStarting && (
              <div className="absolute inset-0 flex items-center justify-center bg-slate-900/70 text-white text-[11px]">
                Menyiapkan kamera...
              </div>
            )}
          </div>

          <input
            ref={galleryInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={handleFileChange}
          />
          <input
            ref={fallbackCameraInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            className="hidden"
            onChange={handleFileChange}
          />

          {!cameraError ? (
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleSwitchCamera}
                disabled={isStarting || isProcessing}
                className="rounded-xl h-10 px-3 text-xs"
              >
                <RefreshCw className="w-4 h-4" />
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => galleryInputRef.current?.click()}
                disabled={isProcessing}
                className="rounded-xl h-10 flex-1 text-xs font-bold bg-slate-100 hover:bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                <ImageIcon className="w-4 h-4 mr-1" /> Galeri
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={handleSnap}
                disabled={isStarting || isProcessing}
                className="rounded-xl h-10 flex-[1.4] text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white"
              >
                <Camera className="w-4 h-4 mr-1" /> {isProcessing ? 'Memproses...' : 'Ambil Foto'}
              </Button>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <Button
                type="button"
                size="sm"
                onClick={() => startStream(facingMode)}
                className="rounded-xl h-10 text-xs font-bold"
                variant="outline"
              >
                <RefreshCw className="w-4 h-4 mr-1" /> Coba Kamera Lagi
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => galleryInputRef.current?.click()}
                disabled={isProcessing}
                className="rounded-xl h-10 text-xs font-bold bg-slate-100 hover:bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                <ImageIcon className="w-4 h-4 mr-1" /> Pilih dari Galeri
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => fallbackCameraInputRef.current?.click()}
                disabled={isProcessing}
                className="rounded-xl h-10 text-xs font-bold"
                variant="outline"
              >
                <Camera className="w-4 h-4 mr-1" /> Buka Kamera Bawaan HP
              </Button>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
            className="rounded-xl w-full text-xs"
          >
            Tutup
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
