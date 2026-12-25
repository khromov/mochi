<script lang="ts">
  import { MochiCaptchaAuto } from 'mochi-framework/components';
  import type { MochiProtectionPageProps } from 'mochi-framework';

  let props: MochiProtectionPageProps = $props();
</script>

<h1>Custom check</h1>
<MochiCaptchaAuto mochi:hydrate {...props} label="Custom label" />
