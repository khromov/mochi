<script lang="ts">
  let { form }: { form?: { greeting?: string; error?: string } } = $props();
</script>

<form method="POST">
  <input name="name" />
  <button>Greet</button>
</form>
<p id="result">{form?.greeting ?? form?.error ?? ''}</p>
