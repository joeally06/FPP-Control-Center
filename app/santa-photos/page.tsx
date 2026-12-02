import ThemedJukeboxWrapper from '@/components/ThemedJukeboxWrapper';
import SantaPhotoSignup from '@/components/SantaPhotoSignup';

export const metadata = { title: 'Pictures with Santa' };

export default function SantaPhotosPage() {
  return (
    <ThemedJukeboxWrapper>
      <div className="flex min-h-screen items-center justify-center p-4">
        <div className="sp-panel w-full max-w-md">
          <SantaPhotoSignup />
        </div>
      </div>
    </ThemedJukeboxWrapper>
  );
}
