"""6 Dec 2026: the user confirmed the leave year runs from each employee's start date."""

from django.db import migrations


def clear(apps, schema_editor):
    LeaveType = apps.get_model("leave", "LeaveType")
    LeaveType.objects.filter(code__in=["sick", "business"]).update(open_questions="")


class Migration(migrations.Migration):
    dependencies = [("leave", "0002_seed_leave_types")]
    operations = [migrations.RunPython(clear, migrations.RunPython.noop)]
