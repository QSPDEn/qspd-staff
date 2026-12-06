from django import forms

from .models import WEEKDAYS, Holiday


class HolidayForm(forms.ModelForm):
    class Meta:
        model = Holiday
        fields = ["date", "name", "kind", "note"]
        widgets = {"date": forms.DateInput(attrs={"type": "date"}, format="%Y-%m-%d")}


class RestDaysForm(forms.Form):
    weekdays = forms.MultipleChoiceField(label="วันหยุดประจำสัปดาห์", choices=WEEKDAYS, required=False,
                                         widget=forms.CheckboxSelectMultiple)
