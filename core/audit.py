"""Helpers for writing audit records."""

import datetime
import decimal

from django.db import models

from .models import AuditLog


def _jsonable(value):
    if isinstance(value, (datetime.date, datetime.datetime, datetime.time)):
        return value.isoformat()
    if isinstance(value, decimal.Decimal):
        return str(value)
    if isinstance(value, models.Model):
        return value.pk
    return value


def snapshot(instance, fields=None):
    """Return a JSON-safe dict of concrete field values (FKs by id)."""
    data = {}
    for field in instance._meta.concrete_fields:
        if fields is not None and field.name not in fields:
            continue
        data[field.attname] = _jsonable(getattr(instance, field.attname))
    return data


def diff(before, after):
    keys = set(before or {}) | set(after or {})
    return {k: {"before": (before or {}).get(k), "after": (after or {}).get(k)}
            for k in sorted(keys) if (before or {}).get(k) != (after or {}).get(k)}


def record(actor, action, obj, before=None, after=None, note=""):
    return AuditLog.objects.create(
        actor=actor if (actor is not None and actor.is_authenticated) else None,
        action=action,
        object_type=obj._meta.label_lower if isinstance(obj, models.Model) else str(obj),
        object_id=str(obj.pk) if isinstance(obj, models.Model) else "",
        before=before,
        after=after,
        note=note,
    )
