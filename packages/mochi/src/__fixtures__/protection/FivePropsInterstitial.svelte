<script lang="ts">
  import { MochiCaptchaAuto } from 'mochi-framework/components';
  import type { MochiProtectionPageProps } from 'mochi-framework';

  let { token, bits, solveBudgetMs, verifyUrl, maxAttempts }: MochiProtectionPageProps = $props();
</script>

<h1>Custom check</h1>
<MochiCaptchaAuto mochi:hydrate {token} {bits} {solveBudgetMs} {verifyUrl} {maxAttempts} />
