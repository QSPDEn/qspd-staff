"""Move uploaded file bytes from the media folder into the database."""

from django.db import migrations, models


def copy_bytes(apps, schema_editor):
    ImportFile = apps.get_model("attendance_import", "ImportFile")
    for f in ImportFile.objects.exclude(stored_file=""):
        try:
            with f.stored_file.open("rb") as fh:
                f.content = fh.read()
        except FileNotFoundError:
            continue  # the SHA-256 and parsed rows remain; only the original copy is missing
        f.save(update_fields=["content"])


class Migration(migrations.Migration):
    dependencies = [("attendance_import", "0002_attendance_report")]

    operations = [
        migrations.AddField("importfile", "content", models.BinaryField(default=bytes, editable=False)),
        migrations.RunPython(copy_bytes, migrations.RunPython.noop),
        migrations.RemoveField("importfile", "stored_file"),
    ]
